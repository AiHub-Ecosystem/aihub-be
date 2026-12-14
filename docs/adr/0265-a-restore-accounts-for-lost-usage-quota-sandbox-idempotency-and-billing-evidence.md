# ADR-0265: A restore accounts for lost usage, quota, Sandbox, idempotency and billing evidence

- Status: Accepted
- Date: 2026-12-14
- Approval: The AIHUB owner confirmed the design-session recommendations
  (round 1 Q1-Q7 and round 2 Q1-Q8) for #2440.
- Related issue: [#2440](https://github.com/AiHub-Ecosystem/aihub-be/issues/2440)
- Amends: [ADR-0165](0165-production-availability-and-single-host-risk.md)
  (the accepted loss window now has a recorded recovery procedure),
  [ADR-0263](0263-restores-re-apply-restrictive-security-acts-from-an-off-database-journal.md)
  (the restore gate gains an evidence-recovery step)
- Builds on: [ADR-0007](0007-postgres-idempotency-no-distributed-locks.md),
  [ADR-0026](0026-usage-completeness-report-boundary.md),
  [ADR-0095](0095-demo-environments-and-sandbox-allowance-policy.md),
  [ADR-0097](0097-billing-statements-adjustments-and-closed-months.md),
  [ADR-0151](0151-serialize-month-close-and-adjustments.md)

## Context

A restore returns every table to its Restore point. Records committed after it
are gone: `usage_records`, `dispatch_attempts`,
`sandbox_dispatch_reservations`, idempotency state, `billing_month_closures`
and `billing_adjustments`. ADR-0165 accepts up to one hour of that loss
(RPO); there is no WAL archiving or point-in-time recovery yet (#504).

The tools in place cannot see the loss:

- `quota:reconcile` overwrites the Redis quota counter with the count from
  `usage_records` unconditionally, with no compare-and-set and no direction
  guard. After a restore the database is older, so a surviving, higher Redis
  count is lowered and described as corrected.
- `usage:report` computes its numerator and denominator from the same
  surviving `usage_records` rows. A request whose row is absent contributes to
  neither, and an operation with no rows is reported healthy (ADR-0026).
- `sandbox_dispatch_reservations` has no consumed state and no Redis counter.
  A dispatched unit stays `reserved` for the month. Rows created after the
  dump disappear, and rows released after it come back `reserved`, so units
  are silently replenished.
- A same-key retry in the lost window finds no idempotency row, claims a fresh
  `pending` one and dispatches to the provider again; it is billed again if it
  completes. A resurrected `pending` row blocks retries until `expires_at`,
  and a resurrected `completed` row can replay a result the application had
  already expired.
- `billing_month_closures` and `billing_adjustments` are append-only, but
  their only copy outside Postgres is the backup itself. A lost closure
  reopens a closed month; a lost adjustment silently disappears.

The non-PostgreSQL copies do not last long enough to be the baseline either:
Loki keeps 30 days with no backup, AIHUB Prometheus keeps 35 days and 2 GB
(ADR-0261), and its token metric carries no Organization label by design.

## Decision

- **One ADR, one procedure.** This record covers all five evidence kinds,
  because they share one baseline and one ordering inside the restore gate.
- **The baseline is captured before the restore.** The gate from #2436 runs
  the capture while the live database and Redis are still readable. When they
  are not readable (the database is already broken), the operator restores
  the latest R2 dump into a scratch database and captures the same shape from
  it. The file is operator-managed JSON written with `--out <path>`; it is
  not uploaded anywhere.
- **One command, `restore:evidence`, with three modes:** `--capture` writes
  the baseline, `--check` (the default) only compares and prints the gaps, and
  `--apply` performs the recovery writes defined here. Nothing else writes.
- **Baseline contents.** A `schemaVersion` field, then one section per
  evidence kind, holding no secret, request body, response body or token:
  - quota: the Redis counter value per Organization and month;
  - Sandbox: the `request_id`s still `reserved`, with Organization, month and
    pool;
  - idempotency: operation, actor scope, the SHA-256 of the key, state and
    `expires_at`;
  - usage: per Organization, operation and month, the count of success
    billable rows;
  - billing: every closure and adjustment row (id, Organization, month,
    operation, requests, reason).
- **The lost window is never read as zero.** The procedure restores what the
  baseline proves and records the rest as unknown with a conservative policy:
  quota is never lowered, Sandbox units are never returned, a month is never
  closed unreconciled, and no usage row is invented. Provider execution,
  token totals, customer charges and costs are never inferred from an absent
  row.
- **Quota.** The gate captures the surviving Redis counters before
  `identity:cache-purge` or `quota:reconcile` runs. `quota:reconcile` gains a
  `--never-lower true` option (the default keeps today's behaviour for the
  daily job), and the restore procedure uses it. A lower restored usage total
  is not proof that spent quota was recovered.
- **Usage.** The gap is printed per Organization, operation and month and
  stays explicitly unknown until reconciled. No synthetic usage row is
  written. If compensation is needed, an operator issues a `billing:adjust`
  with a reason and a `badj_` id.
- **Sandbox** stays gated until reconciled. Missing reservations are
  re-inserted from the baseline by `request_id`, which is idempotent. Rows
  that the baseline records as `released` but that the restore brought back
  `reserved` are listed for the operator and never released automatically.
  `quota:reconcile` alone is not accepted as Sandbox recovery.
- **Idempotency.** The ADR and the runbook record the honest limit:
  at-most-once is not held across the loss window, and a retry there is the
  accepted ADR-0165 loss, not a guarantee. The procedure marks `pending`
  rows past their hard deadline as failed and never touches unexpired ones.
  Operational evidence keeps no raw submission, credential or response
  payload.
- **Billing** is fail-closed. `billing:statement --close`, `billing:adjust`
  and the usage prune refuse to run while the current closure/adjustment set
  differs from the baseline by missing rows, until an operator reconciles and
  re-inserts them from the baseline. A closed month never silently reopens,
  and a lost credit neither disappears nor applies twice. Repeated AI
  execution is distinguished from duplicate customer collection; no existing
  payment or invoice integration is claimed to be verified.
- **Rehearsal.** Reconciliation logic is covered by a `test/db/` spec run in
  the database lane with real Postgres and Redis. The full procedure is a
  runbook in `docs/operations/` with a checklist per scenario: older Postgres
  with newer surviving Redis; loss of both stores; all rows removed in a known
  post-snapshot window; Sandbox reaching an Organization limit and the shared
  500-dispatch limit, including dispatched failure and timeout; a closure and
  an adjustment made after the snapshot. The overall restore rehearsal stays
  with #2436.

## Alternatives considered

- **Recompute everything from the restored rows and call it done.**
  Rejected: it reports healthy while quota, Sandbox units and billing records
  are silently lost.
- **Infer the lost requests from downstream or provider evidence.**
  Rejected: no such evidence exists for the full window, and guessing would
  invent tokens, charges and execution.
- **Journal every usage and dispatch row off-database like the Security
  journal** (ADR-0263). Rejected: that journal is for restrictive security
  acts; usage is high-volume and the hourly dump plus a captured baseline
  already bound the loss.
- **Upload the baseline to R2 automatically.** Rejected: a second sink and a
  new lifecycle for a file the operator already keeps with the incident.
- **Auto-release resurrected Sandbox reservations.** Rejected: it returns
  units the Organization may already have spent.
- **Reopen a closed month automatically when its closure is missing.**
  Rejected: it turns a lost row into a billing change without a decision.

## Consequences

- Reopening traffic takes longer: capture, check, decide and apply happen
  before the #2436 checklist passes.
- Part of the loss window stays unknown and is recorded as such rather than
  hidden in a healthy-looking report.
- Billing close, adjustment and prune are blocked until an operator has
  reconciled against the baseline.
- The baseline is only as good as the file: without it, the operator falls
  back to the latest dump as the baseline.
- At-most-once idempotency is explicitly not promised across the loss window.
