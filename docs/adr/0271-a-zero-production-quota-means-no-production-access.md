# ADR-0271: A zero Production quota means no Production access

- Status: Accepted; amends ADR-0041 and ADR-0052 (#370)
- Date: 2026-12-19
- Decision 7 ended on 2026-12-24: #146 shipped `org:set-terms`, see the amendment in [ADR-0044](0044-organization-suspension-boundary.md)
- Related issue: [#370](https://github.com/AiHub-Ecosystem/aihub-be/issues/370)
- Amends: [ADR-0041](0041-self-serve-organization-creation-boundary.md) (zero quota refused, deployment-configured quota), [ADR-0052](0052-self-serve-organization-capabilities.md) (100 requests a month)
- Related: [ADR-0260](0260-hard-stop-caps-the-bill-and-the-quota-gate-is-best-effort.md) (quota, Hard stop, and the audit requirement this record temporarily excepts), [ADR-0057](0057-graded-request-order-is-a-declared-contract.md) (the graded request order: the no-access check sits before rate-limit admission, and a confirmed completed replay still passes)

## Context

A verified AIHUB User Account could create three Self-serve Organizations, each entitled to Writing and Speaking on Production with a monthly quota and Hard stop, with no payment or operator step. Production has no ceiling across Organizations, and there is no price or invoicing yet, so AIHUB paid for that model usage. The only throttle was the registration rate limit.

Separately, a Production Organization whose stored quota is zero answered `429 QUOTA_EXCEEDED`, or `503 REDIS_UNAVAILABLE` when the quota counter could not be read under Hard stop. Both suggest that waiting helps, when a zero quota means the Organization has no Production access at all.

## Decision

1. **Self-serve Organizations have Sandbox only; Production access is an operator act.** An aggregate budget across Self-serve Organizations was rejected (one farmer exhausts it and real users are refused), as was a lower per-Organization or per-account cap (more accounts defeat it).
2. **The representation is a Production monthly request quota of `0`.** No new column and no new flag. `null` still means unlimited. The rule applies to every Organization, operator-created ones included: an operator "freezes" an Organization by setting `0`, not `null`.
3. **A zero Production quota is refused as `403 PRODUCTION_ACCESS_REQUIRED`**, non-retryable, on every Production graded path: Writing sync grading, Speaking sync grading, and Speaking grading job submission (before any reservation or queue write). The decision is made from the stored quota right after authentication, before rate limiting and without reading the quota counter, so a missing counter or a Redis outage cannot turn it into a `503` or a `quota_unverified` admission. The `403` path is not rate-limited because it reads and writes no counter and calls no provider.
4. **Sandbox is unaffected.** A Sandbox request already has no monthly quota, and keeps its dispatch ceilings, allowance and per-account cap.
5. **Confirmed completed replays are still served** (ADR-0260), and Speaking jobs accepted while the quota was positive run to completion; stopping them would need a drain story of its own.
6. **The Self-serve quota is not deployment configuration.** It is fixed at `0`, so one configuration line cannot reopen the path.
7. **Until the operator command that changes commercial terms (#146) ships, Production access is granted by a documented runbook SQL step**, visible to the gateway within the identity-cache ceiling (at most 60 seconds). That step records **no audit event**, a temporary exception to ADR-0260's requirement that every quota change leaves one; it ends when #146 ships. Existing Self-serve Organizations are reviewed by an operator one by one, largest quota first, with a read-only listing in the runbook.

## Consequences

- **Worst case after this change** is the shared Sandbox ceiling: under USD 5 a month for Writing, estimated from the captured provider fixtures; no Speaking figure exists. A farmer can still exhaust the shared Sandbox pool, accepted, with alerting owned by #369.
- A customer with a positive quota keeps today's behavior: `429` at quota exhaustion, and Hard stop's `503` when the counter cannot be verified.
- The control sits on the Organization, so it holds for accounts created through Google sign-in as well as email and password.
- New Self-serve customers cannot grade on Production until an operator acts; the integration guide explains this and how to ask.
- The Customer Web error-code contract must list `PRODUCTION_ACCESS_REQUIRED` before this merges, because CI checks it.
- The interim SQL grant is un-audited, which is the reason it is temporary.
