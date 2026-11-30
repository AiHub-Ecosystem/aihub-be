# ADR-0208: Coordinate Speaking result ownership erasure with job completion

- Status: Accepted; local ownership erasure and atomic async completion implemented
- Date: 2026-11-30
- Related issues: [#1510](https://github.com/AiHub-Ecosystem/aihub-be/issues/1510), [#288](https://github.com/AiHub-Ecosystem/aihub-be/issues/288), [#407](https://github.com/AiHub-Ecosystem/aihub-be/issues/407)
- Amends: [ADR-0159](0159-async-speaking-grading-job-on-v2-with-bullmq.md), decision 5, for atomic job success and ownership persistence

## Context

`speaking_v2_result_ownership` authorizes reads and aggregation by Organization,
environment, End-User ID, kind, and result ID. It has no subject-scoped deletion
operation. Deleting `speaking_grading_jobs` leaves these records intact, and
the worker currently records ownership before attempting its conditional job
success update. An erased or recovery-failed job can therefore leave ownership
behind. Synchronous question, Part, and Test grading also record ownership.

The [provider's 2026-11-02 statement](../contracts/ai-services/ai-speaking-grading-v2.4.md#5-tenant-storage-and-v1-compatibility)
says stored results do not expire automatically. The no-age-expiry rationale
in proposed [ADR-0138](0138-batch-ai-service-breaking-changes-into-public-v2.md)
matches that evidence; 30-day job retention is a separate policy. The provider
statement is repository evidence as of that date, not a new live verification.

## Decision

Issue #1510 delivers the ownership-store erasure capability, atomic async
completion, its inventory entry, and isolation/race tests. The public erasure
API, authorization, admission coordination, provider deletion, and durable
cross-store recovery remain with #288/#407.

### Erasure scope and retention

Add `eraseByEndUser({ organizationId, endUserId }): Promise<number>` to the
existing ownership application port and expose a use case through Speaking's
public facade. Use the existing Organization-scoped transaction seam. Delete
all kinds for the exact pair, with no environment filter; preserve other
Organizations, other end users, and case-distinct End-User IDs. Return the
deleted count, return zero on repetition, and propagate database errors through
the existing application error translation.

Each invocation acts on one explicitly selected database. Production and
Sandbox use separate databases, so the parent workflow invokes both and records
completion independently. The component adds no endpoint or CLI. Removing an
ownership record revokes the local relationship; it does not establish provider,
metering, audio, log, or backup erasure.

Keep ownership while the associated provider results remain available; do not
add an age-based prune under the current indefinite-retention contract. Revisit
this decision when the provider introduces an expiry or a confirmed deletion
workflow changes the result's lifecycle.

### Atomic async completion

Make the existing job repository's `succeed` operation persist job success and
its response/optional Part ownership in one short PostgreSQL transaction:

1. Conditionally update the running job, returning its stored Organization,
   environment, End-User ID, and optional Part result ID.
2. Only when that update matches, insert all required ownership records in the
   same transaction, preserving the existing duplicate-insert behavior.
3. Commit both effects together. No matched job means `false` and no ownership
   writes; any insert failure rolls back the success update and all inserts.

The conditional update locks the same job row as subject-scoped job deletion
and terminal failure. Keep the conditional update and ownership inserts inside
one infrastructure-owned atomic database operation. Remove the worker's
separate ownership writes and dependency, update the port's success contract,
composition wiring, fakes, and direct repository callers accordingly.

Moving ownership writes after `succeed` without a transaction is insufficient:
erasure could run between the success update and the inserts. No provider
request runs inside the transaction. Preserve the existing no-redispatch rule,
quota handling, and metering behavior, including usage evidence for an already
dispatched call whose job was erased.

### Parent workflow ordering and completion

Before the final local deletion sequence, the parent workflow must prevent new
work for the subject and settle already-admitted submissions and synchronous
ownership writers across all instances. This includes submissions that have
not yet persisted a job. Such coordination is currently absent; #1510 does
not introduce a general fencing service or declare online erasure complete.
Proposed [ADR-0184](0184-evaluate-fencing-tokens-for-lease-owned-workers.md) is
an evaluation, not an available production guard.

With those preconditions established, delete the subject's jobs before deleting
ownership in each database. If a worker completion commits first, job deletion
waits for it and the subsequent ownership deletion removes its inserts. If job
deletion wins, the worker's conditional success update matches nothing and
inserts nothing. Retrying either deletion is safe.

The async transaction does not protect synchronous writers. A client disconnect,
request timeout, expired lease, missing job row, or process-local counter alone
does not prove that all subject work has settled. The parent workflow must also
account for provider and metering work before erasing those stores, record
per-store outcomes, and resume incomplete steps through forward recovery.

This operation erases existing relationships; it does not permanently ban an
End-User ID. Later authorized grading may create new ownership. The parent
workflow owns when admission can resume and must not report complete end-user
erasure while provider or other required store deletion remains unconfirmed.

## Implementation and verification consequences

The implementation uses one data-modifying CTE statement for the conditional
job update and ownership inserts. PostgreSQL commits or rolls back the whole
statement atomically, preserving the decision above without an additional
interactive transaction or a transaction-client API on the ownership repository.
The existing synchronous ownership insert remains separate. The erasure use
case is exported through the Speaking public facade; its repository uses the
Organization-scoped transaction seam.

No schema migration is required for these two repository changes. Older workers
can still insert ownership outside the new transaction: activate erasure only
after every writer capable of doing so has been upgraded or confirmed settled.
A rollback target used while erasure is active must retain this protection.
Release activation remains a separate authorization.

Implementation acceptance requires:

- Real database deletion tests covering all three kinds and both environment
  values, other Organizations with the same End-User ID, other end users in the
  same Organization, case-distinct IDs, and a repeated zero-count deletion.
- Database tests for missing/failed jobs and all-or-nothing success plus
  response/Part ownership. Exercise both worker-completion/job-deletion orders
  with explicit synchronization, followed by ownership deletion; use no sleeps.
- Updated worker tests preserving dispatched-call metering after erasure,
  failure handling, and at-most-once provider dispatch. Run focused suites,
  the database lane, `check:changed`, and `verify` for the implementation.

Parent-workflow acceptance separately requires cross-instance admission/drain
evidence, both database targets, and failure/resume tests proving that an
unconfirmed store prevents a complete-erasure result. This decision records
the local implementation; the parent-workflow guarantees remain pending.
