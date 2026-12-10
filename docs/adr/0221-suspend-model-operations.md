# ADR-0221: Suspend model operations through the Production control plane

- Status: Accepted. Implementation pending.
- Date: 2026-12-02
- Related issue: [#399](https://github.com/AiHub-Ecosystem/aihub-be/issues/399)
- Amends: [ADR-0057](0057-graded-request-order-is-a-declared-contract.md), admission order for model operations
- Related: [ADR-0145](0145-operator-dry-runs-and-actor-provenance.md), [ADR-0159](0159-async-speaking-grading-job-on-v2-with-bullmq.md), [ADR-0182](0182-security-reads-use-postgres-writer.md), [ADR-0215](0215-sandbox-writing-practice-session-upstream-assignment.md)

## Context

An Operator needs to stop model traffic for one operation during an incident.
A downstream can return successful but incorrect results, so a circuit breaker
may stay closed. Production and Sandbox can both send calls during blue-green
overlap, and a Speaking worker can send a call without a new HTTP request.

## Decision

**Scope.** An Operation Suspension targets one exact model-metered Operation ID
in Production, Sandbox, or both. It covers Writing exercise generation and
grading. Synchronous and queued Speaking question grading share
`speaking.v2.question-grading`. Job polling and dedicated result reads remain
available under their existing rules.

**State and audit.** Store suspension state by Operation ID and Environment in
the Production PostgreSQL control plane. Update the selected environments and
append the audit records in one transaction. Keep each audited change's
previous and new state, reason, time, and active Operator account with
`self_declared_operator` provenance. Sandbox may read the state from the writer
using a narrowly scoped role. It has no write access to the shared state or
audit. The existing Operator CLI previews the mutation without writing and
distinguishes the environment selector from the database-target confirmation.

**Request admission.** After API-key authorization and End-User identity
resolution, check suspension before Graded admission, quota reservation, or
idempotency. Apply this to synchronous requests and Speaking job submission.
A fresh writer read starting after the suspension commits sees the new state.
An absent row from a successful read means enabled. A missing or failed read
refuses admission. There is no Redis, local-cache, or replica fallback. A
suspension returns the existing retryable `503 AI_SERVICE_UNAVAILABLE`, even for
an exact idempotent replay on that route. The stored result remains available
after resumption within its original replay window. Count refusals with bounded
Operation ID and Environment labels. Keep local refusals out of AI Service
failure and model-usage accounting.

**Send confirmation.** Before an outbound attempt can pass its final fresh
writer check, record that attempt durably on its own Environment's PostgreSQL
writer. Both writes and reads must have acknowledged outcomes before the
attempt can send. Use a fresh snapshot after registration. This ordering makes
every attempt that could still send after a suspension commits visible to the
Operator's drain check. Apply the rule to every outbound send and retry.
Account for transport retries before declaring an attempt safe to release.
An already-sent call may finish and settle normally.

CLI suspension succeeds only after every potentially sending attempt in the
selected environments has been proven unable to initiate another send. Release
an attempt after confirming that it cannot send again or that its owning
process has stopped. An elapsed deadline alone does not prove that a stalled
owner has stopped. On timeout or unverifiable evidence, keep the committed
suspension and return a distinct unconfirmed outcome. Repeating the command
can confirm the existing suspension. A newer resumption invalidates an older
suspension confirmation.

Send-lifecycle settlement (#2346): recording an attempt's provider outcome
also stamps when that attempt settled. The owning invocation records the
outcome only after the attempt's send has settled, so the stamp proves this
attempt can never initiate another send — a lifecycle fact separate from the
provider outcome it accompanies. A completed ambiguous failure therefore
keeps `outcome_unknown` evidence under ADR-0092 while no longer blocking
confirmation. An attempt with no settlement stamp (still live, owner lost
before the write was acknowledged, or written before the stamp existed)
remains unconfirmed; elapsed time never settles it.

**Queued Speaking.** Keep an accepted job queued if suspension prevents its
send. Check before its durable dispatch mark, delay retries, and preserve its
original expiry. Resume the same job if re-enabled in time. Otherwise the
existing expiry path releases its reservations. A pre-send refusal does not
spend a model attempt. A sent or ambiguous attempt remains subject to
ADR-0159's settlement and no-automatic-redispatch rules.

**Compatibility rollout.** Migration 0088 adds `dispatch_attempts.environment`
with a `production` default, so the previous release continues to insert and
read its known columns while the new column is present. Previous readers ignore
the additive column and previous writers can only create `production` evidence.
The release that understands this additive value starts writing `sandbox`
attempts only after that reader-compatible release is deployed. Suspension
tables are additive and previous releases do not read or write them.

## Cutover and verification

Enable Operator use only after all serving slots and workers, including
draining slots, enforce the gate. Rolling back to an image without the gate
requires first blocking the affected ingress routes and stopping all
corresponding worker and retry sends. Use a compatible rollback image if
either protection cannot be demonstrated.

Test both environments, atomic changes selecting both, and CLI preview and
audit. Exercise early refusal before quota and replay, denial during writer or
Redis failure, and unaffected reads. With a controlled downstream and real
PostgreSQL, hold an attempt between its final check and send, then race the
suspension. Cover timeout, retry, worker loss, and a concurrent resumption.
Verify actual downstream receipts, normal settlement for sends already made,
and queue resumption or expiry without a second reservation. Document the
Operator command, its bounded confirmation deadline, and the rollback steps in
the deploy runbook.
