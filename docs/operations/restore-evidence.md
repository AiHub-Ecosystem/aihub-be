# Restore evidence

This runbook covers `restore:evidence` and the billing guards that protect a
restore's lost window ([#2440](https://github.com/AiHub-Ecosystem/aihub-be/issues/2440),
[ADR-0265](../adr/0265-a-restore-accounts-for-lost-usage-quota-sandbox-idempotency-and-billing-evidence.md),
[ADR-0275](../adr/0275-restore-evidence-baselines-are-scoped-and-conservative.md)).
A restore returns every table to its Restore point, so usage, quota, Sandbox,
idempotency and billing records committed after it are gone. No surviving
report can see that loss: `usage:report` computes both sides of its ratio from
the same surviving rows (ADR-0026), and `quota:reconcile` without a direction
guard would lower a surviving higher counter. This procedure keeps a baseline
from before the restore and compares against it afterwards.

The window costs evidence, not just time. Usage and dispatch rows in it are
unknown until reconciled, quota counters may have to be kept rather than
rebuilt, Sandbox units may be unaccounted, idempotency at-most-once is not held
across it, and billing close/adjust/prune are blocked until the closure and
adjustment set is reconciled. Each unknown is recorded as unknown; none is
read as zero.

## Restore-gate checklist

Run the recovery commands as one-off containers as in
[`deploy-vps.md`](deploy-vps.md#real-restore-fence-replace-validate-lift-2436),
with the fence held for the whole sequence.

1. **Fence.** `./scripts/ops/backups/restore-fence.sh fence`.
2. **Capture the baseline before any restore.**

   ```sh
   scripts/cli/cli.mjs restore:evidence --capture --actor <you> \
     --restore-point <Restore point ISO> --out /evidence/restore-baseline.json
   ```

   This writes the file atomically with mode `0600`. Keep it with the incident:
   it is operator-managed and never uploaded. When the live database or Redis
   cannot be read, restore the latest R2 dump into a scratch database and
   capture from it instead with `--source dump --dump <object name>`; that is
   weaker evidence and `--apply` will ask you to acknowledge it.

3. **Build, swap and validate.** As in `deploy-vps.md`, recording
   `restore-validate-swap --restore-point <dump stamp>`.
4. **Check the baseline against the restored database.**

   ```sh
   scripts/cli/cli.mjs restore:evidence --actor <you> \
     --baseline /evidence/restore-baseline.json
   ```

   `--check` is the default and writes nothing. Review every
   `restore_evidence_*` line before applying.

5. **Apply the conservative recovery.**

   ```sh
   scripts/cli/cli.mjs restore:evidence --apply --actor <you> \
     --out /evidence/restore-baseline.json
   ```

   Apply is ordered and retry-safe: quota, Sandbox, idempotency, then billing.
   A failure stops the later kinds and prints what already succeeded; rerun it
   after fixing the cause, since every completed effect is skipped on retry.

6. **Reconcile quota without lowering a surviving counter.**

   ```sh
   scripts/cli/cli.mjs quota:reconcile --target <tier> --never-lower true
   ```

   A `quota_reconcile_never_lower` line with `outcome: preserved` means Redis
   survived higher than the restored database and was kept;
   `redis_count: null` means the counter was missing, not zero.

7. **Record `restore-evidence`** once every unknown has either been reconciled
   or been explicitly waived with a reason and the admission policy for it:
   `./scripts/ops/backups/restore-fence.sh record restore-evidence`.
8. **Continue the reopen checklist** (`restore-reapply`, `session-token-reset`,
   `closed-account-reerase`, `identity-cache-purge`, `email-restore-recover`),
   then `restore-fence.sh lift`.

A waiver is an operational decision: it clears the gate step and never creates
recovery evidence. Record the actor, the reason and the admission policy.

## The baseline file

One JSON document, `schemaVersion: 1`, validated on read. Every section is
required: a missing one fails instead of reading as empty.

| Field                          | Holds                                                                                                                              |
| ------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------- |
| `source`                       | `kind` (`live` or `dump`), the dump name for a dump source, the database, the Redis database index, who captured it and when       |
| `restorePoint`, `window`       | The Restore point and the affected window (`from` the Restore point, `to` the capture)                                             |
| `quota`                        | The surviving Redis counter per Organization and month                                                                             |
| `sandbox`                      | `request_id`s `reserved` and `released`, with Organization, month and pool, and the persisted allowance `defaults` and `overrides` |
| `idempotency`                  | Operation, Organization, actor scope, SHA-256 of the key, state and `expires_at`                                                   |
| `usage`                        | Success and billable counts per Organization, operation and month                                                                  |
| `billing`                      | Every closure and adjustment row                                                                                                   |
| `requests`, `dispatchAttempts` | Bounded request and dispatch inventory (1,000 rows each) with `total` and `truncated`                                              |

It holds no key, request or response body, token total, provider payload or
credential. Reading it rejects symlinks, a non-regular file, a truncated or
malformed document, and an unsupported schema version.

## What apply does, per kind

| Kind        | Recovery                                                               | Never                                                                          |
| ----------- | ---------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| Quota       | Raise a missing or lower counter to the baseline                       | Lower a higher surviving counter                                               |
| Sandbox     | Reinsert a missing reservation by `request_id` (idempotent)            | Release a `released` unit the restore brought back `reserved`                  |
| Idempotency | Mark an expired `pending` row failed                                   | Touch an unexpired `pending` or any `completed` row, or recreate a missing row |
| Usage       | Nothing: no row is invented                                            | Infer provider execution, tokens, charges or cost from an absent row           |
| Billing     | Reinsert an exact missing closure or adjustment under the billing lock | Reinsert over a month closed again with another total (conflict)               |

## Billing guards

`billing:statement`, `billing:adjust` and `usage:prune` accept `--baseline
<path>`. With one supplied they refuse to run while a closure or adjustment of
the baseline is missing (or a closure total changed), printing
`restore_billing_guard_missing` per row, until an operator reconciles and
reinserts it. This means a lost closure cannot silently reopen a closed month
and a lost credit neither disappears nor applies twice. Repeated AI execution
in the lost window is a different thing from duplicate customer collection: the
first is a provider call that may run again, the second is money taken twice,
and some adjustment id makes the second impossible. This source audit does not
verify any existing payment or invoice integration.

## Rehearsal scenarios

Each scenario was exercised in `test/db/billing/restore-evidence.spec.ts`
(`bun run test:db -- test/db/billing/restore-evidence.spec.ts`) against real
PostgreSQL and Redis, and is repeated here for the full restore rehearsal
(#2436 owns that rehearsal).

- **Older Postgres, newer surviving Redis.** The Redis counter survives higher
  than the restored database. Expected: `restore_evidence_quota` with
  `outcome: preserved`, and `--never-lower` writes nothing. A lower restored
  usage total is not proof that spent quota was recovered.
- **Loss of both stores.** Usage and dispatch rows are gone from Postgres and
  Redis. Expected: `restore_evidence_usage` gaps per Organization, operation
  and month, plus `restore_evidence_inventory_gap` per proven missing row;
  everything stays `unknown`. A healthy `usage:report` is not evidence.
- **All rows removed in a known post-snapshot window.** The inventory proves
  entire missing request and dispatch rows, and a truncated baseline reports
  the count beyond its limit as unknown rather than zero. The Restore point and
  affected window are in the baseline.
- **Sandbox at an Organization limit and at the shared 500-dispatch limit,
  including dispatched failure and timeout.** A dispatched unit stays
  `reserved` for the month, so a restored older row set is replenished silently.
  Expected: missing reservations are reinserted by `request_id`, resurrected
  `released` rows are listed and left `reserved`, and a changed allowance or
  override is reported as a conflict for the operator. `quota:reconcile`
  alone is not Sandbox recovery.
- **A closure and an adjustment made after the snapshot.** Both are reinserted
  with their original identity under the billing lock; a month closed again
  differently is a conflict that stops recovery. If the closure is lost, the
  month is not reopened automatically: the operator decides.

## Idempotency limits

At-most-once is not held across the lost window: this is the accepted
[ADR-0165](../adr/0165-production-availability-and-single-host-risk.md) loss,
not a guarantee. A same-key retry after the restore may find no row, claim a
fresh `pending` one and dispatch again. For a restored row:

- **missing** is unknown: the request may have run, so the retry is reported
  honestly, not blocked;
- **pending and unexpired** is never touched: the request may still be running,
  and it is not a safe instruction to dispatch again;
- **pending and expired** past its hard deadline is marked failed by apply;
- **completed** is preserved and replays; a provider result completed after the
  snapshot cannot be recreated from the baseline, and it is reported unknown.

No raw submission, credential or response payload is kept as operational
evidence. If a result is needed, the customer retries and the ordinary 24-hour
contract applies from then on.
