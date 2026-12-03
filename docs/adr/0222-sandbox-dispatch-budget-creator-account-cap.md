# ADR-0222: Cap self-serve Sandbox dispatches by creating User Account

- Status: Accepted
- Date: 2026-12-02
- Approval: User approval of the recommended options for Q1–Q27 in the issue #443 design discussion.
- Related issue: [#443](https://github.com/AiHub-Ecosystem/aihub-be/issues/443)
- Related alert issue: [#369](https://github.com/AiHub-Ecosystem/aihub-be/issues/369)
- Amends: [ADR-0095](0095-demo-environments-and-sandbox-allowance-policy.md) for Sandbox admission protection.

## Context

ADR-0095 gives each Organization a default Sandbox allowance of five grading
dispatches per UTC calendar month and keeps a shared environment ceiling of 500.
The Organization allowance is durable and admission is fail-closed, but a user
can still create several legitimate Organizations and aggregate their allowances.
The demo or trial path also uses the shared environment pool and can consume up
to 50 dispatches per month. Issue #443 requires protection for customers that
share the environment without changing the public quota error contract.

The current UTC-month advisory lock serializes reservations for the 500-unit
environment ceiling. That lock remains appropriate at the current scale. Its
scalability limit and a future upgrade threshold for several thousand monthly
dispatches are recorded for follow-up.

## Decision

1. **Existing policy baseline.** The ADR-0095 defaults remain authoritative: an
   Organization receives five Sandbox dispatches per month, the shared Sandbox
   environment allows 500 dispatches per month, and the demo or trial path has
   its existing 50-dispatch monthly cap in that shared pool. The old 25-per-
   Organization description in issue #443 is historical.
2. **Creating User Account cap.** Self-serve Organizations created by one AIHUB
   User Account share an aggregate cap of 10 dispatches per User Account per
   UTC month. The cap follows `Organization.createdByUserAccountId`, which is
   the stable Creating User Account attribution. Membership, ownership changes,
   and User Account closure or anonymization do not change that attribution.
3. **Standing pool.** Reserve 100 dispatches per UTC month as a hard standing
   pool. Only an explicit Sandbox operator grant can use it. A Production key,
   Production status, or a null `createdByUserAccountId` does not grant standing
   access. Self-serve Organizations always remain subject to the User Account
   cap. A granted Organization still obeys its own Organization allowance but
   bypasses the User Account cap.
4. **Pool snapshot.** Each reservation snapshots its pool as `customer` or
   `standing` when created. Existing reservations are classified as `customer`.
   Revoking a grant blocks new standing reservations immediately, while existing
   reservations keep their original pool and remain unchanged by grant or
   allowance edits.
5. **Reservation month.** Submit reserves in its current UTC month. Queued
   Speaking jobs revalidate the dispatch month's Organization, account, pool,
   and environment limits, preserving #2110 and ADR-0159. Admission atomically
   moves the existing row into that month and retains its pool snapshot. A
   refusal releases the old unused unit. A month change while waiting or reading
   retries in a fresh transaction under the new month's lock. Only rows with
   status `reserved` count. Release returns capacity at every applicable level.
6. **Idempotency and concurrency.** Same-month idempotent submissions reuse the
   existing reservation. Rollover revalidation moves the same row without taking
   a second unit. A completed successful Writing replay consumes no new unit.
   Concurrent reservations across Organizations created by one account use the
   global month lock.
7. **Lifecycle.** A closed User Account cannot create new Organizations, but
   closing or anonymizing it does not remove the creator attribution or release
   existing Organizations from the aggregate cap. Demo or trial retains its
   current shared-pool treatment and cap.
8. **Policy failures.** Creator lookup, operator-grant lookup, or hard-limit
   configuration failures fail closed with a retryable internal error. Missing
   policy is never interpreted as unlimited.
9. **Configuration.** Runtime or operator configuration provides the
   environment ceiling, User Account cap, standing reserve, and concurrency
   defaults. Defaults are documented and validated at startup. The current
   global UTC-month advisory lock remains while the environment ceiling is 500.
   The lock's scalability limit and an upgrade threshold for several thousand
   dispatches are documented for future work.
10. **Alerting.** Alert when at least 50% of the environment budget has been
    used by or before the middle of the UTC month. Alerting and metrics contain
    no User Account IDs, Organization IDs, emails, credentials, or grant
    identity.
11. **Public contract.** Keep the public refusal as `429 QUOTA_EXCEEDED`.
    Internal diagnostics may distinguish User Account cap, customer-pool
    exhaustion, standing-pool exhaustion, and environment exhaustion. Public
    allowance responses and schemas do not expose User Account caps, grants, or
    pool details.
12. **Verification.** Acceptance coverage includes Organization allowance
    exhaustion, one User Account exhausting the aggregate cap across several
    Organizations, concurrent cross-Organization reservations, standing-pool
    allocation and self-serve exclusion, the demo or trial cap, rollover,
    release, idempotency, lowered overrides, and migration of existing rows to
    `customer`.

## Considered options

- **Rely on the Organization allowance and the 500-unit ceiling.** Rejected:
  several legitimate Organizations can still aggregate enough allowance to
  block unrelated customers.
- **Treat Production status as standing access.** Rejected: Production status
  is not an explicit Sandbox grant and would make standing admission depend on
  an unrelated key state.
- **Move standing Organizations to unlimited or extra Organization allowance.**
  Rejected: standing access is a pool choice, while the Organization allowance
  remains an independent safety limit.
- **Recompute old reservations after a grant or allowance change.** Rejected:
  changing historical reservations would make release and idempotent replay
  nondeterministic.
- **Expose account and pool details in the public allowance response.** Rejected:
  the public contract does not need internal abuse-control topology and would
  expose policy state.
- **Replace the global month lock now.** Rejected at the current 500-unit
  ceiling. Revisit when the recorded several-thousand-dispatch threshold is
  reached.

## Consequences

One User Account can no longer consume the customer pool by creating multiple
Organizations. The standing pool protects explicitly granted Organizations from
self-serve exhaustion while keeping each granted Organization's own allowance.
Reservation rows gain a stable pool classification, and admission must resolve
creator and grant policy before reserving.

The public API keeps its existing quota response. Operators gain configurable
limits and earlier capacity warning. Closing a User Account does not erase the
historical creator relationship, so account lifecycle handling must preserve that
attribution for budget enforcement.

The implementation lives in the Gateway Sandbox budget adapter, the control-plane
organization policy read, migration 0088, runtime configuration, and monitoring
alerting.

## Integration and rollout

The earlier #443 draft kept queued reservations in their submission month.
Main's accepted #2110 implementation and ADR-0159 require dispatch-month
revalidation. This record preserves that behavior and adds the account and pool
checks under the same lock. ADR-0222 takes the next free number because main
already assigned ADR-0219 to the Undeliverable Recipient List.

Migration 0088 adds a non-null pool with the `customer` default. N-1 readers
ignore the new column, and N-1 inserts receive that default. Migration 0089
validates existing rows. The two migrations are additive. The prior dispatcher
cannot enforce account or pool limits, so complete the Sandbox dispatcher
rollout before relying on the standing reserve. Existing operator-provisioned
Organizations without creator attribution require an explicit `sandbox_standing`
grant. A null creator alone never grants access.

The month lock serializes admissions across Organizations and database clients.
Review lock-wait latency before raising the environment ceiling to 5,000 monthly
dispatches or more. Keep the lock until a replacement preserves atomic checks
at Organization, creator-account, pool, and environment levels.
