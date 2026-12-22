# ADR-0215: Keep Sandbox Writing practice sessions on their assigned upstream

- Status: Accepted. Sandbox cutover pending; edge block coverage amended by [ADR-0277](0277-one-public-api-hostname-with-tier-selected-by-key-prefix.md)
- Date: 2026-12-01
- Related issue: [#2137](https://github.com/AiHub-Ecosystem/aihub-be/issues/2137)
- Amends: [ADR-0202](0202-writing-practice-sessions.md), Sandbox pilot routing and shutdown
- Amended 2026-12-03: the blue-green script blocks the Sandbox practice-session route at the edge, in the same reload, whenever it serves an image without the assignment migration, and verifies the block on the public edge ([#2208](https://github.com/AiHub-Ecosystem/aihub-be/issues/2208)).

## Context

Writing owns the exercise plan and stored exercises. AIHUB chooses between
Writing Dev and Writing Production for Sandbox practice requests. Re-evaluating
the pilot allowlist on each dispatch can send a previously opened session to an
upstream that has none of its exercises.

## Decision

1. For Sandbox, atomically resolve and persist the upstream in PostgreSQL before
   the first outbound dispatch. Scope the assignment to the Environment,
   authenticated Organization, resolved End-User ID, and normalized caller
   session UUID. Concurrent first requests use the persisted winner. Keep the
   assignment across dispatch failures and for the lifetime of the session.
   If the assignment cannot be resolved, return a retryable error without
   dispatching. The Production Environment continues to use Writing Production.
   Assignment queries keep explicit Organization and End-User predicates. The
   table is temporarily exempt from row-level security until #298 supplies the
   least-privilege runtime role required by [ADR-0109](0109-adopt-postgres-row-level-security-as-tenant-backstop.md).
2. The pilot allowlist controls new assignments. Removing an Organization from
   the allowlist leaves its existing Dev assignments usable while Dev dispatch
   remains authorized. Keep the connection settings available for those
   sessions, even when the enrollment list is empty.
3. Use the existing operator CLI to pause and resume Dev dispatch without a
   deploy. Persist the pause in the shared Sandbox PostgreSQL database. Every
   Dev attempt, including a retry, must honor the pause. The command reports
   success only once no attempt can start a new call against Dev across the
   Sandbox slots. A call already sent may finish. If the sender cannot verify
   authorization, refuse the Dev attempt with a retryable error.
4. A completed idempotency replay stays available for its existing 24-hour
   window. A request that would contact a paused Dev upstream returns
   `409 WRITING_SESSION_RESTART_REQUIRED` with `retryable: false` and
   instructions to create a new session UUID and idempotency key. New sessions
   use Writing Production while Dev is paused. Existing Dev assignments may
   resume when Dev dispatch is authorized again. Publish the new error code as
   an additive change to the existing error envelope.
5. Include assignments in the existing Writing subject erasure procedure. Stop
   new requests for the subject and settle outstanding work before completing
   erasure. The 24-hour replay window is independent of assignment retention.

## Cutover and rollback

See the [operator procedure](../operations/sandbox-provisioning.md#writing-practice-session-routing).

Preserve legacy assignments supported by verified evidence. Before reopening
traffic, confirm QA has drained legacy sessions with unknown upstreams, cleared
their UUIDs, and stopped pending retries for them. Verify a new session with a
fresh UUID and idempotency key. Delay cutover for any affected non-QA callers
whose session assignments remain unresolved.

Constrain rollback to releases that honor stored assignments. If an older
release is required, block the Sandbox practice-session route at the edge until
a compatible release is serving it again.

## Verification

- Reopen a saved exercise with a fresh idempotency key after adding or removing
  the Organization from the allowlist. Verify that new sessions follow the
  updated policy and that removing the last Organization preserves authorized
  Dev sessions.
- Verify restart, concurrent first dispatches, and a timeout after Writing
  receives a first request. Verify that the same caller UUID resolves
  independently for different Organizations or End-User IDs.
- Race a prepared Dev send or retry in one slot with a pause from another.
  Verify that no Dev call begins after the pause reports success, that an
  already-sent call can finish, and that existing Production assignments and
  completed replays still work.
