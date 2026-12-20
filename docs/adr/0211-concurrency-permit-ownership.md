# ADR-0211: Concurrency permits distinguish overlapping Speaking job claims

- Status: Accepted; amended by [ADR-0212](0212-renew-concurrency-permits-during-execution.md) for permit lifetime and [ADR-0274](0274-bound-ambiguous-concurrency-lease-cleanup.md) for bounded cleanup
- Date: 2026-11-30
- Approval: User approval of the recommended options for Q1–Q5 in the local issue #2018 design discussion.
- Related issue: [#2018](https://github.com/AiHub-Ecosystem/aihub-be/issues/2018)
- Amends: [ADR-0159](0159-async-speaking-grading-job-on-v2-with-bullmq.md) for concurrency accounting of overlapping worker claims
- Builds on: [ADR-0147](0147-graded-pipeline-engine-owns-execution-lifecycle.md)

Previously, the Speaking worker used the durable job ID as its concurrency member. An
expired pre-dispatch claim can be recovered while its worker still runs, so a
second claimant can overwrite the first claimant's hold. Either worker can win
the conditional dispatch mark, and the losing worker releases its permit.

Each overlapping claim of a Speaking grading job owns a separate Concurrency
permit. Both live claimants count against the Organization's ceiling until
their respective holds are released or reclaimed by the stale-lease policy.
A replacement claimant must wait when the ceiling is full. The durable job ID
continues to identify the job, its dispatch, metering and reservations.
Repeated acquisition by the same synchronous request continues to refresh one
permit. The latest acquire accepted by Redis owns the refreshed hold. A release
or detached cleanup from an earlier acquire cannot remove that hold. The
current capacity check remains: acquisition is refused at either applicable
ceiling, including a repeat acquire for an existing request ID. A refused
acquire leaves the previous live hold intact. Once a refresh is accepted, the
new lease owns settlement; the limiter does not reference-count prior leases.

A single member with a latest-owner generation was considered and rejected for
overlapping Speaking claims. If the older worker wins the dispatch mark, the
newer worker can legitimately release its own latest-generation member while
the older worker is still dispatching. Comparing generations before release
does not close that ordering. Claim fencing would require a broader change to
the durable worker lifecycle.

The accepted trade-off counts overlapping claimants conservatively, including
their preparation work. A dead claimant can delay recovery until its permit
ages out. Permit lifetime and abandoned-work recovery remain governed by the
lease policy and the related work in #423, #929 and #855.

Ownership must distinguish the logical request or job, the execution holding a
slot, and the acquire attempt allowed to remove that hold. The Speaking worker
gives every overlapping claim its own execution identity while preserving the
durable job ID for dispatch, metering and reservations. The synchronous engine
keeps its request's execution identity across repeat acquires. An acquire's
ownership value is known before its Redis write, so cleanup after a lost reply
can target only that write. Millisecond timestamps alone cannot distinguish
two acquires accepted in the same millisecond.

New and previous releases share the existing Organization and Sandbox sorted
sets, with millisecond age scores and the existing expiry policy. New execution
members must be distinct from legacy raw request/job ID members so an old
worker's unconditional removal cannot delete a new member. Previous releases
continue to count and age-prune the new members. Separate counter keyspaces
are rejected because each release could then admit up to its own ceiling.
Races between legacy workers remain possible until those workers drain; a
mixed-version rollout is not a complete fix for legacy-to-legacy races.

The Redis limiter encodes the Organization, logical request and optional
execution ID in a `permit:` member. Each acquire generates a UUID owner token
before its write. The acquire script writes that token to a per-execution
`aihub:v1:inflight-owner:` key with the stale-window TTL, atomically with the
sorted-set update. The release script compares that token before removing the
member from either applicable sorted set and deleting the owner key. Immediate
release and detached recovery use the same script. The owner key only records
release authority; the existing sorted sets remain the sole capacity counters.
Its independent TTL prevents abandoned ownership records from accumulating on
a continuously busy Organization. Speaking supplies a fresh execution UUID for
each claimed execution; synchronous callers omit it to retain request refresh.

The implementation reaches the concurrency application port and Redis limiter,
the Speaking worker's permit acquisition, their unit specs, and the relevant
real-Redis regression and fault-injection specs. ADR-0147's synchronous lifecycle
owner and ADR-0159's durable single-dispatch guard remain in place. Changing the
claim/recovery state machine, widening admission at capacity, and resolving
the separate stale-age undercount in #423 are outside this decision.

Implementation evidence must cover both dispatch-winner orderings of overlapping
Speaking claims; release and lost-reply cleanup after a newer acquire; two
acquires in the same millisecond; synchronous refresh, latest-lease settlement
and refusal at capacity; both Sandbox ceilings; abandoned-permit expiry and
release after a Redis outage; and shared counting across adjacent releases.
The real-Redis race must show that a further request is still refused at the
ceiling while the winning worker's permit remains held. A mocked lease alone
does not establish that property.

The real Redis and PostgreSQL regressions live in
`test/db/tenant-isolation/concurrency-ownership.spec.ts`; lost-reply cleanup and
outage recovery run in
`test/db/tenant-isolation/fault-injection/redis/gateway-redis-fault.spec.ts`. Limiter
unit specs retain coverage of bounded recovery, pre-write refusal and shutdown
draining. The deterministic age tests inject Redis time at the client boundary
and exercise the real scripts without waiting out the stale window.
