# ADR-0279: Shed grading only when the fair share cannot serve an Organization within its share

- Status: Accepted; decisions 1 and 4 amended by ADR-0280, implementation pending (#2567)
- Date: 2026-12-25
- Approval: The AIHUB owner accepted this record on 2026-12-25, including the
  equal split and the wait of up to 2 s.
- Related issue: [#2554](https://github.com/AiHub-Ecosystem/aihub-be/issues/2554)
- Amends: [ADR-0173](0173-gateway-prioritized-load-shedding.md) for the trigger
  and the tiers it sheds
- Amends: [ADR-0218](0218-ai-service-dispatch-fair-share.md) for the
  per-Organization ceiling
- Related: [ADR-0227](0227-coordinate-adaptive-dispatch-and-fair-share.md),
  [ADR-0255](0255-shared-capacity-across-organizations.md),
  [#398](https://github.com/AiHub-Ecosystem/aihub-be/issues/398),
  [#1884](https://github.com/AiHub-Ecosystem/aihub-be/issues/1884),
  [#2424](https://github.com/AiHub-Ecosystem/aihub-be/issues/2424)

## Context

One Organization's grading burst makes AIHUB refuse nearly all grading for every
Organization. In the
[validation run for #2423](https://github.com/AiHub-Ecosystem/aihub-be/issues/2423#issuecomment-8051378403),
AIHUB accepted 0.8% to 20.8% of a normal Organization's requests while another
one burst, against 100% without the burst.

Three rules combine to cause it:

1. The fair share lets one Organization hold just under 90% of an origin's
   adaptive limit (ADR-0218). At the initial limit of 10, that is 8 slots.
2. One or two requests from a second Organization then reach 90%. At that point
   shedding refuses every grading request of every Organization in `onRequest`,
   before AIHUB knows who is calling (ADR-0173).
3. Shedding ends only after 20 s below 75%. When it ends, the burst fills the
   slots again.

ADR-0218 expected a second Organization to reach dispatch "without being shed".
The measurement shows that it does not.

High utilization is also a weak sign of overload since ADR-0218. The fair-share
queue keeps slots busy on purpose, and it already bounds the excess: 10 waiters
per Organization and origin, and 2 s per wait.

## Decision

1. **Shedding starts when the fair share fails, not when slots are busy.** The
   trigger becomes a fair-share wait that expires while its Organization is
   below its ceiling. `DispatchFairShare` already reports this outcome as
   `saturated`: an Organization within its share could not get a slot in time.
   The level still rises one step at a time, is still shared through Redis, and
   still recovers after 20 s below 75%.
2. **Competing Organizations get equal shares.** While two or more
   Organizations hold slots or wait at an origin, one Organization's ceiling is
   `max(1, ceil(limit / competing Organizations))`, never above today's
   ceiling. An Organization that is alone keeps today's ceiling. AIHUB never
   cancels running work, so an Organization over a lowered ceiling only stops
   taking new slots until it is back under it.
3. **The refusal codes stay.** Work over an Organization's share gets
   `429 CONCURRENCY_LIMIT`. A request within its share that finds the origin
   full gets `503 AI_SERVICE_UNAVAILABLE`. Shed requests get
   `503 SERVICE_OVERLOADED`.
4. **AI Service saturation sheds only `best-effort`.** `standard` routes call no
   AI Service, so refusing them frees no slot. Level 2 has no trigger left, and
   protecting the process itself belongs to the process-pressure refusal
   (ADR-0255 section 7, #2424).

Decisions 1 and 2 ship together. Neither is enough alone.

## Evidence

A discrete-event model of the queue, the ceiling and the shedding rule, with the
benchmark's traffic (victim 3 requests per second, offender 12) and a fixed
adaptive limit. Each cell is the victim's accepted share, averaged over five
seeds.

| Arm, adaptive limit 10 | Today | Decision 1 only | Decision 2 only |  Both |
| ---------------------- | ----: | --------------: | --------------: | ----: |
| `same_operation`       | 0.078 |           0.206 |           0.094 | 1.000 |
| `tenant_slow`          | 0.078 |           0.167 |           0.094 | 1.000 |
| `aggregation_max`      | 0.053 |           0.166 |           0.094 | 1.000 |

The model's "today" column is close to the 0.017 to 0.075 that both benchmark
runs measured for these arms, so it reproduces the mechanism. It is not a
prediction of exact values: it holds the adaptive limit constant, while the real
one moves.

The offender also gains. Its completed requests rise from 0.8 to 2.3 per second
in `same_operation`, because slots are no longer left free while AIHUB refuses.

**What this does not fix.** The equal share has to be large enough for the
victim's own traffic. The victim needs about five Speaking slots.

| Adaptive limit | Victim accepted share, both decisions | Victim p95 |
| -------------: | ------------------------------------: | ---------: |
|             10 |                                 1.000 |     2.05 s |
|              8 |                                 1.000 |     2.36 s |
|              6 |                                 0.839 |     3.92 s |
|              4 |                                 0.667 |     3.92 s |

At a limit of 4 the victim gets only 0.833 even without an offender. Slow work
lowers the limit that fast work shares, which is #1884. When the provider is
slow for everyone (`provider_slow`), both decisions raise the victim from 0.056
to 0.428, not to 1.

## Considered options

- **Refuse an Organization over its share right after authentication**, as #2554
  first proposed. Not needed: the fair-share queue already knows each
  Organization's held slots and refuses its excess. A second check would
  duplicate that rule in another place.
- **Decision 1 without decision 2.** Rejected: the burst keeps up to 90% of the
  slots, so the victim's waits expire and shedding starts anyway.
- **Decision 2 without decision 1.** Rejected: two Organizations at equal shares
  still fill the origin, which is exactly today's trigger.
- **Recover sooner, or shed a fraction of requests.** Rejected: the normal
  Organization still loses requests because of the other one's burst.
- **Keep the current behavior.** Rejected: #398 could not claim that grading is
  isolated between Organizations.
- **Weighted shares by plan.** Out of scope, as in ADR-0218: no tenant tier
  exists.

## Consequences

- An Organization within its equal share keeps its grading while another one
  bursts, as long as that share covers its traffic.
- A bursting Organization loses capacity as soon as a second one is active: at a
  limit of 10, from 8 slots to 5. It gets `429 CONCURRENCY_LIMIT` for the rest.
- More refused requests reach authentication and the queue than today. The rate
  window, `max_concurrent` and the queue bound limit that cost; #2424 protects
  the process.
- An idle Organization costs nothing: only one that holds a slot or waits counts
  as competing. One short request still halves the other Organization's ceiling
  while it runs.
- Fairness stays per process, as in ADR-0218.
- The shedding denominator of ADR-0227 stays for recovery, but no longer decides
  when shedding starts.

## Required evidence before #2554 closes

- Specs for `DispatchFairShare`: the ceiling with one, two and three competing
  Organizations, a ceiling that falls while slots are held, and round-robin
  order.
- Specs for the governor: full slots alone do not start shedding, and one
  expired wait within the share does.
- The `isolation` profile again, with
  `scripts/ops/capacity-benchmark/isolation-tolerance.json` unchanged. The
  accepted share must be 1 in `same_operation`, `tenant_slow`,
  `aggregation_max` and `jwks_max`. If p95 exceeds the tolerance because
  requests wait for a slot, the owner accepts a bound here before #2554
  closes. The next section records it.
- `docs/integration-guide.md` describes when each code is returned.

## Measured result and accepted p95 bound

[Run 51704801390](https://github.com/AiHub-Ecosystem/aihub-be/actions/runs/51704801390)
(2026-12-25, three runners) measured this decision against the tolerance of
1.05. The accepted share was 1 in all four required arms and no request was
shed in them. It was 0.025 to 0.206 before.

- `same_operation`, `aggregation_max` and `jwks_max` stayed within the p95
  tolerance.
- `tenant_slow` did not. When every offender request is slow, the victim's
  Speaking p95 was 1.05 to 1.18 times the control, about 0.4 s at most, because
  its requests wait for a slot. **The AIHUB owner accepted a p95 ratio of up to
  1.20 for this arm on 2026-12-25.** The tolerance file and the other arms keep
  1.05, so the benchmark still reports this arm as breached; compare it with
  this bound.
- `provider_slow` still breaches, with an accepted share of 0.047 to 0.058. A
  provider that is slow for every Organization is #1884.
