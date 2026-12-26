# ADR-0218: AI Service Dispatch Fair Share

- Status: Accepted; downshift shedding denominator and expired-demand coordination amended by [ADR-0227](0227-coordinate-adaptive-dispatch-and-fair-share.md); shared-capacity extension accepted by [ADR-0255](0255-shared-capacity-across-organizations.md) (#398); per-Organization ceiling under competition amended by [ADR-0279](0279-shed-grading-only-when-the-fair-share-cannot-serve.md), implementation pending (#2554)
- Date: 2026-12-02
- Approval: User approval of the recommended options for Q1–Q16 in the local issue #1605 design discussion.
- Related issue: [#1605](https://github.com/AiHub-Ecosystem/aihub-be/issues/1605)
- Builds on: [ADR-0185](0185-adaptive-concurrency-limit-for-ai-service-dispatch.md)
- Related: [ADR-0058](0058-concurrency-permit-is-acquired-and-released-by-one-unit.md), [ADR-0192](0192-gateway-multi-instance-admission.md), [ADR-0211](0211-concurrency-permit-ownership.md)

## Context

Issue #1605 asked for weighted fair queuing at ingress, so that one
Organization's burst cannot monopolize the event loop, JSON parsing, and
downstream sockets. The current code shows a different scarce resource.

Each Organization already holds at most `max_concurrent` Concurrency permits
(default 20), refused fail-fast with `429 CONCURRENCY_LIMIT`. Each AI service
origin has a process-local adaptive limit of 2 to 20 (ADR-0185), refused
fail-fast with `503 AI_SERVICE_UNAVAILABLE`. One Organization's ceiling can
therefore equal or exceed the whole origin limit: a single bursting
Organization fills every dispatch slot, and every other Organization is
refused. Grading bodies are small, so parsing is not the bottleneck; dispatch
slots are.

Load shedding samples `inFlight / limit` for the same origin and sheds the
`best-effort` tier at 0.9. Every catalog operation is `best-effort`. A single
Organization holding 90% of the slots therefore makes the gateway shed every
Organization's grading requests in `onRequest`, before any fairness check can
run.

## Decision

1. **Resource.** Fairness divides one AI service origin's adaptive dispatch
   capacity. It is enforced in `DownstreamHttpClient`, next to the adaptive
   limit, for every dispatch, including Speaking worker jobs. The dispatcher
   passes the Organization ID and Environment with each dispatch.
2. **Per-Organization ceiling.** One Organization may hold at most
   `max(1, ceil(limit × SHEDDING_POLICY.enterShedLevel1) − 1)` slots of an
   origin, computed from that origin's current adaptive limit. With a limit of
   20 that is 17; with 10 it is 8; with 2 it is 1. A single bursting
   Organization therefore never pushes utilization to the shedding entry, so
   other Organizations still reach dispatch. When two or more Organizations
   fill the origin, the load is real and shedding behaves as before.
3. **Bounded wait.** A dispatch that cannot take a slot waits in its
   Organization's FIFO queue for that origin. When a slot frees, it goes to
   the waiting Organization below its ceiling that holds the fewest slots;
   ties go round-robin. All Organizations weigh the same: `max_concurrent` is
   a ceiling, not a priority, and is not used as a weight.
4. **Limits.** A waiter leaves the queue after `min(2 s, remaining dispatch
deadline)` or when its request is aborted. One Organization may have at most
   10 waiters per origin. These are constants in a policy object beside the
   limiter, not runtime configuration.
5. **Refusals.** Both refusals are marked definitely-not-dispatched, like the
   existing bulkhead refusal.
   - A full Organization queue, or a wait that expires while the Organization
     is at its ceiling, returns `429 CONCURRENCY_LIMIT` with diagnostic
     `dispatch:fair_share_exceeded` and the retry hint the Concurrency permit
     refusal already uses.
   - A wait that expires while the Organization is below its ceiling means the
     origin is saturated. It returns the existing `503 AI_SERVICE_UNAVAILABLE`
     with `ai_service:bulkhead_exhausted`.
   - An abort ends a wait exactly as its bound does, with the same 429 or 503.
     The dispatch deadline usually fires at that bound too, so one rule keeps
     the answer deterministic.
     No new public error code is added. Refusals and abandoned waits never
     reached the provider, so the circuit breaker does not count them.
6. **Unattributed dispatch.** A dispatch without an Organization ID uses one
   shared bucket that is treated as a single Organization.
7. **Process-local.** Queues and ceilings live in each process, because the
   adaptive limit they divide is itself process-local (ADR-0185). This is a
   deliberate exception to ADR-0192, which governs customer-facing admission
   allowances, not dispatch capacity. With several instances, fairness holds
   within each instance only.
8. **Metrics.** `aihub_dispatch_fair_queue_depth` (gauge) and
   `aihub_dispatch_fair_queue_wait_seconds` (histogram), labelled by `origin`
   and `environment`. No Organization label, to bound cardinality.

The undici Pool hard ceiling of 20 and the per-Organization Concurrency
permit are unchanged. Waiters do not count as in-flight work for shedding.
While dispatches wait at an origin, the adaptive limit treats each completed
request as load at the limit. The demand is held back by the fair share, not
absent, so a limit that fell to its minimum can still recover when only one
capped Organization is sending.

## Considered options

- **Ingress queue before body parsing.** Rejected: the Organization is known
  only after API-key authentication, and parsing is not the scarce resource.
- **Fail-fast fair share with no queue.** Rejected: a short burst within
  capacity would be refused instead of served moments later.
- **Unbounded or long waits.** Rejected: requests would accumulate inside
  their own 30–60 s deadlines.
- **Work-conserving sharing, or a ceiling of `limit − 1`.** Rejected: a
  newcomer could wait up to 60 s for a Speaking slot to free, and a ceiling
  above the shedding entry lets one Organization trigger shedding for all.
- **Teaching shedding to ignore one Organization's excess.** Rejected:
  shedding runs in `onRequest`, before the Organization is known.
- **Weights from `max_concurrent` or a tenant tier.** Rejected: no tenant tier
  exists; pricing and plans belong to #398 and #76.
- **A new `ORGANIZATION_INGRESS_QUEUE_FULL` code.** Rejected: the customer's
  action is the same as for `CONCURRENCY_LIMIT`.
- **Redis-shared fair queues.** Rejected for now: the divided capacity is
  per process. Revisit when AIHUB runs several instances in Production.

## Consequences

A single Organization running alone loses about 15% of one origin's dispatch
capacity. In exchange, another Organization arriving during its burst reaches
dispatch without waiting for the burst to drain and without being shed.

Customers see no new error code; refusals are told apart only by diagnostic
and metrics. The fairness guarantee is per instance. Specs verify the ordering
deterministically with held downstream responses rather than by measuring p99
latency.
