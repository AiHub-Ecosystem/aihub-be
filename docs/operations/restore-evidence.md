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
2. **Record the Restore point on the fence.**

   ```sh
   export AIHUB_RESTORE_COMMANDS_AVAILABLE=baseline-capture
   ./scripts/ops/backups/restore-fence.sh record baseline-capture \
     --restore-point <Restore point ISO>
   ```

   The capture below binds its window to that recorded point, and
   `readRestoreFence` needs it: a marker without `restore_point` is not a held
   fence for `restore:evidence`.

3. **Capture the baseline before any restore.** Capture runs under the held
   fence too, with the fence marker's Restore point, so traffic cannot change
   the snapshot while it is read. The `app` one-off runs UID 10001 with a
   read-only root and no evidence mount, so use the `ops-evidence` service,
   whose host directory is mounted writable at `/evidence` (it holds no
   secrets):

   Run each evidence one-off through `restore-fence.sh evidence-run`. It holds
   the fence lock, grants the UID-10001 container temporary read access to the
   owner-only marker, and removes that access after the command, including
   after an error. Use the wrapper after every `record` or `waive` operation;
   direct `docker compose run` cannot read the marker.

   The baseline retains each Sandbox reservation's nullable API-key ID so
   trial dispatches remain attributed to the same key after recovery. A
   legacy baseline without this field remains readable, but a missing
   reservation stays unknown because recovery cannot safely recreate it with
   an assumed null key ID.

   ```sh
   export AIHUB_EVIDENCE_HOST_DIR=/srv/aihub/restore-evidence
   # The deployment directory holding the held fence marker, mounted
   # read-only at /run/aihub-app; the one-off sets APP_DIR and
   # AIHUB_RESTORE_FENCE_MARKER to it because the image has no HOME.
   export AIHUB_DEPLOY_DIR=$PWD
   # Compose creates a missing bind source as root, but the one-off runs as
   # 10001, so the directory must exist and belong to it first.
   sudo install -d -o 10001 -g 10001 -m 0700 "$AIHUB_EVIDENCE_HOST_DIR"
   ./scripts/ops/backups/restore-fence.sh evidence-run ops-evidence \
     scripts/cli/cli.mjs restore:evidence --capture true --actor <you> \
     --target production \
     --restore-point <Restore point ISO> \
     --out /evidence/restore-baseline.json
   ```

   Every later check and apply one-off reads the same directory, so it must
   keep that ownership for the whole restore.

   The Sandbox tier runs the same three commands against `ops-evidence-sandbox`
   with `--profile ops --profile sandbox`, its own Sandbox database and Redis
   URL, and a separate baseline file (for example
   `/evidence/restore-baseline-sandbox.json`), with `--target sandbox` instead
   of `--target production`. The service mounts only the
   Sandbox secrets and Redis, so a Sandbox run never reads Production state and
   a Production run never reads Sandbox state.

   A mutating command (capture or apply) must pass `--target` matching the
   deployment on both tiers (including `--target sandbox`), or the CLI refuses
   before dispatch; `--check` is read-only and takes no target.

   This writes the file atomically with mode `0600`. Keep it with the incident:
   it is operator-managed and never uploaded. When the live database or Redis
   cannot be read, restore the latest R2 dump into a scratch database and
   capture from it instead. Dump capture takes no `--target`: it reads the
   named scratch database rather than a deployment. First write the scratch
   connection string and the declared scratch database into mode-0600 files
   owned by the one-off's UID/GID on the host (the one-off runs as
   `10001:10001`, so a root-owned file would be unreadable inside it, as with
   the runtime secret files):

   ```sh
   sudo install -m 0600 -o 10001 -g 10001 /dev/null /srv/aihub/scratch-database-url
   # Read the URL without echoing it and without putting it in the command
   # string (shell history or process arguments): stdin goes to sudo tee.
   read -r -s -p 'scratch DATABASE_URL: ' SCRATCH_DATABASE_URL; echo
   printf '%s\n' "$SCRATCH_DATABASE_URL" | \
     sudo tee /srv/aihub/scratch-database-url >/dev/null
   unset SCRATCH_DATABASE_URL
   # tee writes as root, so restore the owner and mode the file needs.
   sudo chown 10001:10001 /srv/aihub/scratch-database-url
   sudo chmod 0600 /srv/aihub/scratch-database-url
   # Declare the restored dump database: a name that merely looks scratchy is
   # not proof, so the marker must name exactly --scratch-database.
   sudo install -m 0600 -o 10001 -g 10001 /dev/null /srv/aihub/scratch-target
   read -r -p 'scratch database name: ' SCRATCH_DATABASE
   printf '%s\n' "$SCRATCH_DATABASE" | \
     sudo tee /srv/aihub/scratch-target >/dev/null
   unset SCRATCH_DATABASE
   sudo chown 10001:10001 /srv/aihub/scratch-target
   sudo chmod 0600 /srv/aihub/scratch-target
   export AIHUB_RESTORE_SCRATCH_MARKER_FILE=/srv/aihub/scratch-target
   export AIHUB_SCRATCH_DATABASE_URL_FILE=/srv/aihub/scratch-database-url
   ```

   Then run the capture; the two files are mounted read-only at
   `/run/scratch-database-url` and `/run/aihub-scratch/target` and are never
   printed:

   ```sh
   ./scripts/ops/backups/restore-fence.sh evidence-run ops-evidence \
     scripts/cli/cli.mjs restore:evidence --capture true --actor <you> \
     --restore-point <Restore point ISO> --source dump \
     --dump <object name> --scratch-database <scratch db> \
     --scratch-database-url-file /run/scratch-database-url \
     --out /evidence/restore-baseline-dump.json
   ```

   The command refuses unless the marker names `--scratch-database`, that
   connection really reaches it, and it is a restore/scratch database, never a
   live one. Delete both files after the capture:

   ```sh
   sudo rm -f /srv/aihub/scratch-database-url /srv/aihub/scratch-target
   unset AIHUB_SCRATCH_DATABASE_URL_FILE AIHUB_RESTORE_SCRATCH_MARKER_FILE
   ```

   The command refuses unless the connection really reaches that scratch
   restore, and it reads no live Redis. A dump
   holds no Redis state, so the quota section is recorded as an explicit
   unknown (`restore_evidence_unavailable`): the gate cannot clear on it until
   an operator reconciles the counters from surviving Redis or waives that
   label with a reason and the admission policy. `--check` may inspect a dump
   baseline as it is; only `--apply` asks you to acknowledge the weaker source
   with `--acknowledge-dump-source true --dump-source-reason <why>
--admission-policy <how admission is held>`. Pass `--source dump` to check
   or apply a dump baseline too (steps 5 and 6 show it): it is then read
   without any live Redis connection, and its source identity is exempt from
   the live database/Redis comparison.

4. **Build, swap and validate.** As in `deploy-vps.md`, recording
   `restore-validate-swap --restore-point <dump stamp>`.
5. **Check the baseline against the restored database.**

   ```sh
   ./scripts/ops/backups/restore-fence.sh evidence-run ops-evidence \
     scripts/cli/cli.mjs restore:evidence --actor <you> \
     --baseline /evidence/restore-baseline.json
   ```

   For a dump baseline add `--source dump --baseline
/evidence/restore-baseline-dump.json` instead.

   `--check` is the default and writes nothing. Review every
   `restore_evidence_*` line before applying. A live baseline must match this
   deployment's configured PostgreSQL endpoint and database, plus its Redis
   database; check and apply refuse one from another tier or store, and a dump baseline must be passed with
   `--source dump`.

6. **Apply the conservative recovery.**

   ```sh
   ./scripts/ops/backups/restore-fence.sh evidence-run ops-evidence \
     scripts/cli/cli.mjs restore:evidence --apply true --actor <you> \
     --target production \
     --out /evidence/restore-baseline.json
   ```

   For a dump baseline add `--source dump --acknowledge-dump-source true
--dump-source-reason <why> --admission-policy <how admission is held>`.

   Apply is ordered and retry-safe: quota, Sandbox, idempotency, then billing.
   A failure stops the later kinds and prints what already succeeded; rerun it
   after fixing the cause. Each retry rechecks current database and Redis
   state, reapplying only safe effects that are still missing. To accept an
   unknown instead of reconciling it, waive it explicitly:
   `--waiver <labels> --waiver-reason <text>
--admission-policy <text>`. The `restore_evidence_gate` line is `cleared`
   only when every unknown was reconciled or waived, and the command exits
   non-zero otherwise.

7. **Reconcile quota without lowering a surviving counter.**

   ```sh
   scripts/cli/cli.mjs quota:reconcile --target <tier> --never-lower true
   ```

   A `quota_reconcile_never_lower` line with `outcome: preserved` means Redis
   survived higher than the restored database and was kept;
   `redis_count: null` means the counter was missing, not zero. The raise is
   one compare-and-set script in Redis, so an increment arriving between the
   read and the write is never lowered; without the flag the nightly job keeps
   its exact overwrite.

8. **Record `restore-evidence`** once every unknown has either been reconciled
   or been explicitly waived with a reason and the admission policy for it:
   `./scripts/ops/backups/restore-fence.sh record restore-evidence`.
9. **Continue the reopen checklist** (`restore-reapply`, `session-token-reset`,
   `closed-account-reerase`, `identity-cache-purge`, `email-restore-recover`),
   then `restore-fence.sh lift`.

A waiver is an operational decision: it clears the gate step and never creates
recovery evidence. Record the actor, the reason and the admission policy.

## The baseline file

One JSON document, `schemaVersion: 1`, validated on read. Every section is
required: a missing one fails instead of reading as empty.

| Field                          | Holds                                                                                                                                                                                                   |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `source`                       | `kind` (`live` or `dump`), the dump name for a dump source, the database, the Redis database index, who captured it and when                                                                            |
| `restorePoint`, `window`       | The Restore point and the affected window (`from` the Restore point, `to` the capture)                                                                                                                  |
| `quota`                        | The surviving Redis counter per Organization and month                                                                                                                                                  |
| `sandbox`                      | `request_id`s `reserved` and `released`, with Organization, nullable API-key ID, month and pool; the allowance `defaults` and `overrides`; and the effective limit and consumed counts per Organization |
| `idempotency`                  | Operation, Organization, actor scope, SHA-256 of the key, state and `expires_at`                                                                                                                        |
| `usage`                        | Success and billable counts per Organization, operation and month                                                                                                                                       |
| `billing`                      | Every closure and adjustment row                                                                                                                                                                        |
| `requests`, `dispatchAttempts` | Bounded request and dispatch inventory (1,000 rows each) with `total` and `truncated`                                                                                                                   |
| `operational`                  | Applied step labels record progress, and waivers record operator decisions; every check still compares database and Redis state                                                                         |

It holds no key, request or response body, token total, provider payload or
credential. Reading it rejects symlinks, a non-regular file, a truncated or
malformed document, and an unsupported schema version.

The Sandbox and idempotency sections are bounded too (10,000 rows each) and
carry their `total`. Rows beyond the bound are unknown, never absent: check
prints `restore_evidence_baseline_truncated` with the unknown count.

## What apply does, per kind

| Kind        | Recovery                                                               | Never                                                                          |
| ----------- | ---------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| Quota       | Raise a missing or lower counter to the baseline                       | Lower a higher surviving counter                                               |
| Sandbox     | Reinsert a missing reservation by `request_id` (idempotent)            | Release a `released` unit the restore brought back `reserved`                  |
| Idempotency | Mark an expired `pending` row failed                                   | Touch an unexpired `pending` or any `completed` row, or recreate a missing row |
| Usage       | Nothing: no row is invented                                            | Infer provider execution, tokens, charges or cost from an absent row           |
| Billing     | Reinsert an exact missing closure or adjustment under the billing lock | Reinsert over a month closed again with another total (conflict)               |

A baseline `reserved` row that now reads `released` is listed
(`released_after_reserved`) and the insert-if-absent recovery keeps the row's
month and pool. Allowance defaults, overrides and per-Organization effective
limits are compared through the admission seam and reported when lower, raised
or unreadable; they are never silently rewritten.

## Billing guards

`billing:statement --close`, `billing:adjust` and `usage:prune` accept
`--baseline <path>`. With one supplied they refuse to run while a closure or
adjustment of the baseline is missing (or a closure total changed), printing
`restore_billing_guard_missing` per row, until an operator reconciles and
reinserts it. This means a lost closure cannot silently reopen a closed month
and a lost credit neither disappears nor applies twice. Repeated AI execution
in the lost window is a different thing from duplicate customer collection: the
first is a provider call that may run again, the second is money taken twice,
and some adjustment id makes the second impossible. This source audit does not
verify any existing payment or invoice integration.

While a restore fence holds, those three writes are refused without a
baseline: a baseline can only be captured under a fence, so the fence is
exactly when the guard must apply. Outside a restore the guard stays opt-in, so
the routine billing close and the daily scheduled prune keep running. A
read-only `billing:statement` is never guarded.

Run these guarded writes through `restore-fence.sh evidence-run` with the
`ops-evidence` service, or `ops-evidence-sandbox` for Sandbox. Those one-offs
mount the held marker; pass `--baseline /evidence/restore-baseline.json` as
well. The ordinary `app` and `app-sandbox` one-offs do not mount the marker,
so they cannot enforce the fence and must not run these commands during a
restore.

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
  snapshot is printed as `completed_after_snapshot` with
  `provider_completion_after_snapshot: true` and `response_recreated: false`:
  the stored replay is preserved, and the result itself is never recreated from
  the baseline. A baseline row that is `failed` now, or vice versa, is a
  conflict left untouched.

No raw submission, credential or response payload is kept as operational
evidence. If a result is needed, the customer retries and the ordinary 24-hour
contract applies from then on.

### Same-key retry after apply

Apply records each settled idempotency step by its canonical identity
(`idempotency:<organization>:<operation>:<actor scope>:<key hash>`) in the
baseline's operational section, and a re-run drops exactly those rows from the
post-apply check. So the retry behaves like this:

- **missing**: nothing is recreated from a hash alone; the unknown stays until
  an operator reconciles or waives it, and a retry may dispatch again.
- **pending, unexpired**: untouched and still unknown; never an instruction to
  dispatch again.
- **pending, expired**: marked failed once, and the step is recorded, so a
  re-run neither repeats it nor reports it as unknown again.
- **failed**: preserved as failed; an equal surviving state is quiet, a
  different one is a state conflict reported as unknown.
- **completed**: preserved and replays, and a completed row is never rewritten.
- **completed after the snapshot**: reported as `completed_after_snapshot`
  with `response_recreated: false`; the provider result is never recreated,
  and a waiver is an explicit operator decision, not recovery evidence.
