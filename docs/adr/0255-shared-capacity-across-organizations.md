# ADR-0255: Shared capacity across Organizations

- Status: Accepted
- Date: 2026-12-14
- Approval: The AIHUB owner accepted this ADR as written on 2026-12-17,
  including aggregate Organization RPM and unpartitioned CPU, disk, and
  Postgres-pool contention.
- Related issue: [#398](https://github.com/AiHub-Ecosystem/aihub-be/issues/398)
- Amends: [ADR-0218](0218-ai-service-dispatch-fair-share.md) — extends its
  scope from AI Service dispatch slots to every shared-capacity class below
- Amends: [ADR-0192](0192-gateway-multi-instance-admission.md) for aggregate
  Organization RPM scope and counter key (#2419)
- Amends: [ADR-0228](0228-gateway-rate-window-clock-and-format-cutover.md)
  for the Organization-scoped RPM counter (#2419)
- Amends: [ADR-0269](0269-defer-gcra-gateway-rate-limiting.md) for the
  fixed-window scope evaluated by GCRA (#2419)
- Builds on: [ADR-0185](0185-adaptive-concurrency-limit-for-ai-service-dispatch.md),
  [ADR-0218](0218-ai-service-dispatch-fair-share.md),
  [ADR-0227](0227-coordinate-adaptive-dispatch-and-fair-share.md),
  [ADR-0173](0173-gateway-prioritized-load-shedding.md),
  [ADR-0006](0006-redis-scoped-role-fail-open.md)

## Context

Issue #398 starts from the noisy-neighbour problem: an Organization's own
allowances (`max_concurrent`, monthly quota, `rate_limit_rpm`) are
Organization-scoped, but the resources behind them are shared by every tenant.
The #327 baseline measured on 2026-10-21 showed the failure mode concretely:
excess load was refused fast at the Organization permit as
`429 CONCURRENCY_LIMIT`, but requests admitted while the shared downstream
pool was full queued inside the HTTP client for about 28-30 seconds and
completed late, although nothing was wrong with them or with the provider.

Since then, part of the decision space has been implemented under other
issues: the adaptive per-origin limit (ADR-0185), Dispatch Fair Share with a
per-Organization slot ceiling (ADR-0218 as amended by ADR-0227), tiered load
shedding (ADR-0173), and fail-closed graded concurrency without Redis
(ADR-0006). What remained undecided — and what this record settles — is how
the remaining shared ceilings are divided or deliberately left undivided:
the Organization rate limit across API keys, process memory and event-loop
pressure, request-path Postgres pools, CPU and disk contention, the JWKS
resolver and object-storage bulkheads, the Speaking upload ceiling, the
blue-green slot-overlap window, whether Production and Sandbox share a
downstream ceiling, and what a request that cannot get capacity observes.

The capacity numbers this issue originally asked #327 and #273 for are
workload- and runner-bound measurements, not Production limits. The retained
baseline is the 2026-10-21 run; graded admission changed afterwards, which
its own rerun triggers declare invalidating. Numeric thresholds below are
therefore set by the measurement method each decision names, not by values
guessed now.

## Decision

The following policy is accepted. Existing controls are distinguished from
planned changes; this record does not establish implementation or capacity
evidence, and does not authorize a production rollout.

### 1. One record, every class named

This ADR is the single decision record for #398. It freezes the list of
shared-resource classes: AI Service dispatch, the Redis concurrency permit,
the Organization rate limit, Sandbox permits, process memory and byte
ceilings, the Speaking upload ceiling, the JWKS resolver, the object-storage
bulkhead, Postgres pools, CPU/libuv contention, disk I/O, process pressure,
and the blue-green overlap window. A new shared class discovered later gets
its own decision (normally a sub-issue of #398 or a successor ADR), not a
silent extension of this list.

### 2. The three downstream quantities keep distinct names

- **Origin dispatch limit**: the process-local adaptive limit per AI Service
  origin (2-20, hard ceiling 20), shared by every Organization and by both
  Environments in the process.
- **Organization slot ceiling**: the Dispatch Fair Share cap on how many of
  that limit one Organization may hold while others wait (ADR-0218).
- **Concurrency permit**: the Redis-backed per-Organization in-flight right
  (`max_concurrent`), acquired after Graded admission.

Docs and metrics must not collapse these into one word such as "share".

### 3. Production and Sandbox share one origin dispatch limit

Production and Sandbox dispatches draw on the same per-origin limit in the
process; the provider's capacity is one budget, so splitting the origin
ceiling by Environment would claim it twice. Sandbox keeps its own separate
permit ceiling (10 shared permits) at admission. Resizing the origin ceiling
itself remains owned by #273, not by this record.

### 4. The Organization rate limit is aggregate across API keys

`rate_limit_rpm` is enforced once per Organization, counter keyed by
Organization, on graded admission and on the standalone rate limiter used by
uploads, Sandbox, and job routes. The per-API-key counter is removed; there
is no second per-key layer. The fixed-window semantics stand, including the
documented boundary burst, and the commercial term regains its literal
meaning: a self-serve Organization with 50 keys receives 60 requests per
minute in total, not per key.

### 5. Refusal semantics: fast, retryable, no monthly quota spent

A request that cannot get shared capacity within the bounded wait is refused
before any downstream call:

- Over its fair share: `429 CONCURRENCY_LIMIT`, retryable, with
  `Retry-After`, after at most the existing 2-second bounded wait in the
  fair-share queue (capped by the request deadline). The literal `503` in
  the original #398 criteria is superseded by this decision; `429` is the
  client-caused concurrency signal and is already documented in the
  integration guide.
- Origin saturated: `503 AI_SERVICE_UNAVAILABLE` (bulkhead exhausted),
  retryable.
- Governor shedding: `503 SERVICE_OVERLOADED`, tiered best-effort then
  standard; `critical` routes are never shed by the governor.

No refusal consumes monthly quota: quota is only compared at admission and
recorded at metering on success. Rate-window consumption at admission is
**not** refunded when a later dispatch-stage refusal ends the request;
shedding in `onRequest` happens before admission and consumes nothing.

### 6. CPU, disk, and Postgres pools are accepted unpartitioned

No per-Organization share is introduced for CPU/libuv thread-pool
contention (including Argon2), single-host disk write throughput
(WAL/fsync), or request-path Postgres connection pools. The accepted guards
are the existing ones: attempt rate limits (#422 family, #2149), statement
and lock timeouts (#383), and the connection budgets (#560, #588, #769).
The consequence is recorded deliberately: under an auth-compute or write
storm these resources degrade cross-tenant, and the isolation evidence in
Decision 11 must say so with measurements rather than claim a bound that
was never enforced.

### 7. Process pressure gets its own refusal, after thresholds are measured

A refusal based on the process itself (event-loop delay/utilization, heap)
is implemented as a new slice of #398, scoped to best-effort grading and
dispatch work; `/health` and `/metrics` stay exempt and `critical` auth
routes keep answering, matching the shedding governor's tiers. Refusals use
`503 SERVICE_OVERLOADED` with `Retry-After` and a `process_pressure` metric
kind. Thresholds live in the runtime configuration schema and are taken from
the point where p95 breaks in the Decision 11 evidence, not guessed. The
hook must use its own measurement source: the metrics histogram is reset on
every scrape and cannot be read as pressure state.

### 8. JWKS resolver and object-storage bulkhead stay process-wide ceilings

The JWKS resolver admits 8 concurrent Organizations per process and the
object-storage client 16 concurrent requests per process. Neither is
divided per Organization; both refusals become distinguishable in metrics
with bounded kinds (`jwks_resolver_full`; the storage bulkhead already
reports `bulkhead_exhausted`). So that a capacity refusal is never mistaken
for a broken customer JWKS endpoint or a failing storage dependency.

Supported maximum key counts for inline and fetched JWKS are set from
measured verifier cost at the maximum set, and over-limit sets are rejected
before persistence or cache admission. Optimising the verifier's per-candidate
parsing is out of scope here (#1714 owns memoization).

### 9. Speaking v2 aggregation gets a measured item maximum

`response_ids` and `part_result_ids` receive an explicit `maxItems` in the
public TypeBox/OpenAPI contract. The provider publishes no maximum, so the
value is taken from measured ownership-query capacity (latency and pool wait
at the maximum array size, per the #398 scenario). Over-limit input is
rejected before the ownership query. No guessed interim cap is shipped.

**Measured value (#2420, 2026-12-26; awaiting the owner's approval): 512
identifiers in each list.** [Run 51819798366](https://github.com/AiHub-Ecosystem/aihub-be/actions/runs/51819798366)
compared 16 to 7,912 identifiers on three runners. Up to 1,024 per request the
event loop was not slower and CPU rose 4% to 11% over 16; at 4,096 the event loop
slowed and CPU rose 34% to 55%. A Test can send both lists, so
512 each stays inside 1,024. The numbers are in
[the capacity benchmark](../operations/capacity-benchmark.md#speaking-v2-identifier-maximum).

This narrows a published `/v2` request, which the release gate treats as
breaking. It ships in 2.36.0 as an accepted change, not in a new major, on this
evidence: the learner with the most results in Production owns 43 responses and 8
Parts, and a request may name only results that its learner owns. A list above 512
could only repeat identifiers. Rolling back restores the unbounded lists.

### 10. Invalid Signed User Assertions get a bounded pre-admission budget

Today a holder of one valid API key can spend JWKS resolution and
cryptographic verification on repeated invalid assertions without consuming
rate, quota, or a concurrency slot, because identity verification precedes
Graded admission. The new budget is keyed by the authenticated API key,
stored in shared Redis state (so the allowance does not multiply by process
count), and counts every failed verification once, including a valid `kid`
with an invalid signature. Its window is 60 seconds and its limit is the
Organization's `rate_limit_rpm`. Exceeding it refuses before verification
work; a valid assertion inside the allowance is unaffected. Redis
unavailability fails closed, like the other limiters. The budget's arithmetic
is recorded with the rate-limit decisions (#1129, #1714, #2149 are
reconciled there, not relied on as the control).

### 11. Evidence is part of the decision, and reruns are mandatory

Isolation is demonstrated, not asserted:

- The capacity benchmark gains an offender/victim scenario: one Organization
  saturates its decided share with a documented mixed short/long workload
  (within supported input limits, multi-key aggregate included) while a
  second Organization runs normal same-operation traffic. The bound is
  relative: the victim's p95 against a victim-only control run on the same
  setup, with the tolerance recorded from the rerun. Downstream queueing,
  Postgres pool wait, and process memory are recorded so database contention
  is inside the result.
- Two-Organization contention also records per-Organization throughput,
  p95/p99, refusal counts by kind, and held concurrency — equal request
  counts alone do not prove a fair resource-time share, and the outcome
  decides whether request-count admission suffices or cost-aware admission
  needs a follow-up issue (coordinated with #1650 and #1272; billing stays
  separate from admission protection).
- Tenant-local skew is distinguished from a shared provider incident: a
  slow-but-valid operation must not let one tenant's work refuse healthy
  same-operation traffic of another (#1884), while provider-wide degradation
  engages the adaptive limit and fast refusal instead of queueing.
- The blue-green overlap is measured on the real host in a supervised
  rollout window, and the rollout is refused when measured CPU/free-memory
  headroom falls below the threshold that measurement sets. The GitHub-hosted
  benchmark proves relative isolation; it is never quoted as host capacity.
- The 2026-10-21 baseline is superseded by the rerun; its documented
  invalidation triggers (admission-chain changes among them) apply to the
  new baseline identically.

### 12. Redis unavailability fails closed everywhere

There is no in-memory fallback pool to divide: graded admission, the
standalone rate limiter, and the pre-admission assertion budget all refuse
retryably when Redis is unavailable or ambiguous (ADR-0006 pattern). The
earlier fallback-share criterion is superseded by removal of the fallback.

### 13. Observability uses bounded refusal kinds, never Organization labels

Aggregate shared-capacity refusals are visible on `/metrics` by bounded
kind: `concurrency`, `rate_limit`, `fair_share`, `shedding`,
`process_pressure`, `jwks_resolver_full`, `object_storage_bulkhead`,
`redis_unavailable`. An Organization ID is never a metric label; an operator
identifies the affected Organization from logs and traces, which carry the
identity the metrics deliberately omit.

### 14. Speaking upload ceiling is decided in #861

The per-process Speaking upload ceiling (8) is a shared resource whose
per-Organization treatment is owned by #861. This record references that
decision instead of restating a second share here.

### 15. Delivery and closure

Implementation lands as sub-issues of #398 (RPM aggregation, Speaking v2
and JWKS maxima, the pre-admission budget, the process-pressure hook, the
capacity evidence), each with its own tests. #398 closes when those slices
are merged, the Decision 11 evidence is recorded, and the integration guide
describes the refusal behaviour. #1669 (CI
capacity gate) and #1272 (DRR scheduling evaluation) are follow-ups that do
not block closure; #273 continues to own provider-side sizing.

## Consequences

- Multi-key Organizations lose the accidental multiplier: traffic that was
  admitted per key can now receive `429 RATE_LIMITED` at the Organization
  allowance. The integration guide's per-key wording must be updated by the
  RPM slice, and the change is a commercial-terms correction, not a bug fix
  customers can opt out of.
- Refusal status codes stay as shipped (429 for over-share); clients already
  documented to honour `Retry-After` need no change.
- Several numbers are deliberately absent from this record (Speaking/JWKS
  maxima, pressure thresholds, blue-green headroom, victim tolerance). Each
  arrives with its measurement slice and a baseline entry; until then the
  corresponding criterion stays open by design.
- CPU, disk, and Postgres-pool contention remain unpartitioned and can
  degrade non-offending tenants; Decision 6 accepts that consequence with
  named guards instead of pretending a share exists.
- The existing fair-share wait remains bounded at 2 seconds; this decision
  adds no waiting queue.
