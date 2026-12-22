# ADR-0275: Restore evidence baselines are scoped and conservative

- Status: Accepted; clarifies [ADR-0265](0265-a-restore-accounts-for-lost-usage-quota-sandbox-idempotency-and-billing-evidence.md) for #2440
- Date: 2026-12-20
- Approval: The AIHUB owner accepted the design-session recommendations (Q1–Q18) for #2440.
- Related: [#2440](https://github.com/AiHub-Ecosystem/aihub-be/issues/2440), [#2436](https://github.com/AiHub-Ecosystem/aihub-be/issues/2436), [ADR-0263](0263-restores-re-apply-restrictive-security-acts-from-an-off-database-journal.md)

## Context

Restore recovery spans PostgreSQL, Redis, an operator-managed baseline file, and a restore fence. No single transaction can roll back all four. Aggregate counts alone cannot identify missing usage or dispatch rows, a missing idempotency row cannot recreate a completed response, and a baseline captured from a dump is weaker evidence than one captured from the live state before restore.

## Decision

- `restore:evidence --capture` runs while the restore fence holds, before the database restore, and writes an atomically created mode-0600 baseline. `--check` and `--apply` require the fence and a Restore point matching its marker. Every mode requires an operator actor. A baseline has a validated schema version, source identity, Restore point, affected window, and bounded non-secret request/dispatch inventory. It rejects symlinks, malformed files, truncation, and unsafe paths.
- A baseline sourced from a named dump may be used to inspect evidence, but `--apply` requires live-source evidence unless an operator explicitly acknowledges the weaker source with a reason and admission policy. Unknown evidence never becomes zero. The restore gate records `restore-evidence` only after apply has completed or every remaining unknown has an explicit operator acknowledgement.
- Apply is ordered and retry-safe rather than falsely atomic across systems. PostgreSQL changes use transactions and billing advisory locks. Redis changes are monotonic or compare-and-set. Each evidence kind records its outcome, retries plan from current store state and reapply only safe effects still missing, and a failure stops subsequent kinds while reporting what succeeded.
- Sandbox baselines include both reserved and released reservation state, including nullable `apiKeyId` so a restored trial reservation retains its per-key budget attribution. A legacy baseline without `apiKeyId` remains readable, but cannot authorize reinserting a missing reservation; that unit stays unknown for manual reconciliation. Missing reservations with identity may be reinserted by `request_id`; resurrected released rows are reported and never released automatically. Missing idempotency rows remain unknown unless a safe non-dispatch tombstone is proven. Expired pending rows may be failed, while unexpired pending rows and completed rows are never rewritten without their original evidence.
- `quota:reconcile --never-lower` distinguishes a missing Redis counter from zero, preserves a higher surviving counter, raises lower or equal counters to the PostgreSQL value, and emits the outcome. Billing guards require the baseline for writes, compare the affected Organization and month under the billing lock, and reinsert only exact missing closure or adjustment rows with their original identity. A conflict stops recovery.
- A waiver records its actor, reason, and admission policy. It clears a gate obligation only as an explicit operational decision and never creates recovery evidence.

## Considered Options

- **Treat the whole apply as one transaction.** Rejected because PostgreSQL, Redis, the baseline file, and the restore marker have no shared rollback boundary.
- **Use aggregate usage counts only.** Rejected because equal totals cannot prove that the same request and dispatch rows survived.
- **Treat a missing Redis key as zero.** Rejected because that silently lowers quota after a restore.
- **Recreate completed idempotency rows without response evidence.** Rejected because it would invent a replay response and could hide a provider result.

## Consequences

The restore gate takes longer and may leave a documented unknown window. Operators must retain the baseline and explicitly approve weaker dump-sourced evidence or waivers. Recovery is safe to retry, but its report must preserve partial-progress details so an operator can continue without repeating side effects.
