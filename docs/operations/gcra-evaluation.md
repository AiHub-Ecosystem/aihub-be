# GCRA evaluation for Gateway rate limiting

Status: evaluation for [#1032](https://github.com/AiHub-Ecosystem/aihub-be/issues/1032). This is a decision record supporting [ADR-0269](../adr/0269-defer-gcra-gateway-rate-limiting.md), not an authorization to change the Gateway runtime limiter or its Redis counter format.

## Scope

This evaluation asks whether Generic Cell Rate Algorithm (GCRA) scheduling should replace the Gateway's fixed one-minute window limiter. It covers the shared Gateway Organization rate path only:

- `RedisRateLimiter` in `src/modules/gateway/admission/infrastructure/redis-rate-limiter.ts`, used by non-graded routes such as uploads and Sandbox;
- the `consume_rate` function in `REDIS_RATE_WINDOW`, embedded in `GRADED_ADMISSION_SCRIPT` in `src/modules/gateway/admission/infrastructure/redis-graded-admission.ts` for graded requests.

Both use `aihub:v3:rl:org:<organizationId>`, Redis `TIME` as the authoritative clock, a 60-second Organization window shifted by `stableOffsetMs(organizationId, 60_000)`, a 120-second key expiry, and the `RateLimitDecision` shape from `src/modules/gateway/admission/application/rate-limiter.port.ts` (ADR-0192, ADR-0228, ADR-0255). Sandbox requests also consume their separately-owned per-API-key 5-RPM cap in the same decision; that cap is outside the GCRA evaluation.

Other rate-limit seams stay out of this evaluation and keep their own accepted ADRs:

| Seam                                              | State and window                                                                                                                                                    | Decision and outage policy                                                                                                       | ADR                                    |
| ------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------- |
| Gateway Organization rate (non-graded and graded) | `aihub:v3:rl:org:<organizationId>` hash (`window`, `count`), shifted 60 s window from Redis `TIME`, `EXPIRE 120`                                                    | `count <= rate_limit_rpm`; refusal waits for Organization window reset plus 0-999 ms jitter; fail-closed `503 REDIS_UNAVAILABLE` | ADR-0192, ADR-0228, ADR-0255, ADR-0116 |
| Organization retry budget (graded)                | `aihub:v1:org-retry:{<sha256(org)>}:<environment>:first/repeats/seen` sorted sets, rolling 60 s; Sandbox and Production keep separate sets per Organization (#2404) | ADR-0113 allowance `max(1, floor(0.10 * first_attempts))`; ordered before quota after rate limit                                 | ADR-0057, ADR-0113                     |
| Monthly quota counter (graded)                    | `aihub:v1:quota:<org>:<period>` string counter                                                                                                                      | refuses when count reaches quota; quota-missing path stops before writing                                                        | ADR-0057                               |
| Auth budgets                                      | `aihub:auth:rate:<sha256(scope:key)>`, fixed TTL window via `INCR` + `PEXPIRE` on first increment                                                                   | `check` reads `GET`/`PTTL`; `consume` increments; bounded per-process fallback when Redis fails                                  | ADR-0096, ADR-0203, ADR-0268           |
| Email send-rate                                   | `aihub:resend:email-send-rate:last-reservation-ms`, interval pacing from Redis `TIME`                                                                               | reserves only after the previous reservation's interval elapsed                                                                  | ADR-0074                               |
| Content proxy                                     | hashed Organization key, fixed TTL window via `SET NX PX` + `INCR`                                                                                                  | 120 per 60 s; bounded per-process fallback                                                                                       | —                                      |
| Sandbox per-key cap                               | `aihub:v2:rl:<apiKeyId>` hash, shifted 60 s window from Redis `TIME`, limit `min(rate_limit_rpm, 5)`                                                                | same Gateway decision and fail-closed behavior                                                                                   | ADR-0095, #1756                        |

The Gateway header contract reports the Organization allowance: `RateLimit-Policy: "organization";q=<limit>;w=60` and `RateLimit: "organization";r=<remaining>;t=<ceil(resetInMs/1000)>` per draft-ietf-httpapi-ratelimit-headers-11. A Sandbox key-cap refusal can occur while the reported Organization `r` remains above zero. #1216 is closed; this evaluation keeps that header shape and changes only the values a GCRA adoption would report.

## Candidate GCRA definition

The prototype is pure policy in `src/modules/gateway/admission/application/gcra-rate-limit.ts` plus an atomic Redis adapter in `src/modules/gateway/admission/infrastructure/redis-gcra-rate-limiter.ts`. The definitions below are part of the evaluation result, not a committed runtime contract.

### Parameters and conventions

- **Clock and precision.** Redis `TIME` supplies integer microseconds since the Unix epoch (`seconds * 1_000_000 + microseconds`). Microseconds keep a non-divisible limit from rounding the interval by more than one unit. The public retry and reset contract converts to milliseconds by rounding waits and resets up, never down.
- **Sustained rate.** `limit` units per 60,000 ms. Emission interval `T = ceil(60_000_000 / limit)` microseconds, so the effective sustained rate never exceeds the declared limit (for example 7 rpm gives `T = 8,571,429` µs and `7 * T = 60,000,003` µs).
- **Allowed burst.** Default `B = limit`, the minute's allowance, with tolerance `tau = (B - 1) * T`. A fresh Organization can spend its `limit` unit-cost requests at once, matching one fixed window's instant capacity; the next request waits one interval. `burstUnits` may only be lowered, not raised above the minute's allowance.
- **Request cost.** Cost is an integer `c` in `[1, B]`, default 1. A request is conforming when `max(tat, now) + (c - 1) * T <= now + tau`. On admission `tat := max(tat, now) + c * T`; on refusal `tat` is unchanged. A cost above `B` can never satisfy the envelope and is rejected as invalid input.
- **Arrival envelope.** `A(delta) <= B + rate * delta` counted in units, checked in integer arithmetic over every interval between admissions. With `B = limit` this removes the 2x burst across adjacent fixed-window boundaries but keeps the one-minute instant burst.
- **Retry delay.** For a refused request, `retryInUs = max(tat, now) + (c - 1) * T - now - tau`; the public hint is `ceil(retryInUs / 1000) + floor(random * 1000)` through the existing `jitteredRetryAfterMs`, so the retry hint keeps its current shape. Passing a retry hint does not reserve future capacity.
- **Standing fields.** `remaining` is the immediate burst capacity after this request: `clamp(floor((now + tau - nextTat) / T) + 1, 0, B)`. `resetInMs` is the time until the burst is full again: `clamp(ceil((nextTat - now) / 1000), 1, 60_000)`. The header shape stays `RateLimit-Policy` / `RateLimit`; the meaning of `r` and `t` changes from fixed-window count/reset to burst capacity/time-to-full-burst.
- **Redis key scope.** One string key per Organization holding the TAT in decimal microseconds. The evaluation prototype uses `aihub:eval:gcra:rl:org:<organizationId>` so it cannot collide with the production `aihub:v3:rl:org:<organizationId>` hash. A production format would need the ADR-0228 maintenance cutover because the two formats do not coordinate consumption.
- **Idle-state expiry.** `SET key <tat> PX ceil((nextTat - now) / 1000)`. Once `now >= tat`, a missing key and a retained key evaluate identically (`tat = now` gives the same admission and next TAT), so expiring at the TAT cannot reopen burst allowance early. The TTL is at most the burst duration, at most 60 seconds, shorter than the current hash's fixed 120 seconds.

### Redis execution, NOSCRIPT and outages

The Lua script reads Redis `TIME`, validates the retained TAT (digits only, safe integer range), evaluates the request and updates the TAT in one execution. Refusals do not write. The adapter calls the script with EVALSHA using the SHA-1 digest Redis script cache expects; a confirmed `NOSCRIPT` response (which proves the command did not execute) is recovered with one EVAL. Recovery is attempted only when the request's remaining deadline covers the gateway client's 400 ms command timeout (`GCRA_SCRIPT_RECOVERY_MIN_BUDGET_MS = 400`). A timeout, connection loss or lost reply is ambiguous, may already have consumed a permit, and is never replayed. Redis errors and unverifiable replies fail closed with retryable `503 REDIS_UNAVAILABLE` and `outageRetryAfterMs` (1000-1999 ms), preserving ADR-0116 and ADR-0192. No local fallback is enabled. The prototype keeps the existing `rate_limit` Redis-unavailable seam metric and health transition reporting.

### Combined graded admission

The graded path combines rate limit, Organization retry budget and quota in one Lua invocation in the order declared by ADR-0057, with a no-write path when a required quota counter is missing. The prototype does not wire a GCRA variant into `GRADED_ADMISSION_SCRIPT`: adopting GCRA would replace the `consume_rate` call there with a `consume_gcra` function returning the allowed flag, retry delay and standing fields, and must keep the retry-budget and quota ordering, the quota-missing no-write path and the #1266 local-quota-lease interaction unchanged. That work is part of any adoption follow-up, not this evaluation.

## Deterministic traces

Unit specs (no Redis, run in the default lane):

- `src/modules/gateway/admission/application/gcra-rate-limit.spec.ts` covers parameter derivation and rounding, fresh-key burst and pacing, the shifted-window boundary contrast (the current fixed window admits 10 of 10 requests across a key boundary at `boundary - 1 ms` and `boundary`; GCRA admits 5 and refuses 5), a steady short-interval offer over 10 minutes with the arrival envelope, interleaved callers at one instant, an adversarial pseudo-random offer, weighted costs (2 + 2 admitted, next cost 2 refused, cost 1 admitted; cost above burst rejected), 500 repeated refusals leaving the TAT unchanged, missing-state equivalence once `now >= TAT`, and retry rounding/jitter bounds.
- `src/modules/gateway/admission/infrastructure/redis-gcra-rate-limiter.spec.ts` covers reply verification and fail-closed mapping, request-cost validation, the EVALSHA arguments, one bounded EVAL recovery on confirmed `NOSCRIPT`, deadline budget boundaries (399 ms refused, 400 ms allowed), failure of the recovery EVAL without a second attempt, non-NOSCRIPT failures never replayed (timeout, connection closed, read-only replica), and health transition logging.

Real-Redis checks run through `scripts/ops/capacity-benchmark/probes/measure-gcra-rate-limiter.ts` (package script `measure:gcra-rate-limiter`) against a dedicated Redis and the `.github/workflows/gcra-evaluation.yml` workflow:

- burst of 60 at limit 60 rpm is admitted, the 61st is refused with a wait inside the 1,000 ms interval, and the next request is admitted after 1,050 ms real time;
- weighted cost 2 + 2 admitted, next cost 2 refused with a wait just under 12 s at 5 rpm, cost 1 admitted;
- two independent connections issuing 100 concurrent requests each on one key admit exactly 60 for GCRA and exactly 60 for the fixed-window limiter;
- `SCRIPT FLUSH` followed by a consume recovers through one EVAL and reloads the script cache; with a 300 ms deadline the same flush fails closed with `REDIS_UNAVAILABLE` and leaves the script cache empty; a later request without a deadline recovers;
- an unreachable Redis fails closed with `REDIS_UNAVAILABLE`.

The harness deletes only its own key prefixes and runs `SCRIPT FLUSH` against the dedicated evaluation Redis. It rejects non-loopback URLs.

## Measurements

Measured 2026-12-16 on GitHub Actions `ubuntu-24.04` (run [49764455738](https://github.com/AiHub-Ecosystem/aihub-be/actions/runs/49764455738), 4 vCPU Intel Xeon Platinum 8573C, Bun 1.4.6-canary.1) against the isolated Redis 7.4.12 service container through the `GCRA rate-limit evaluation` workflow. This is a loopback command-execution comparison, not a production capacity estimate: production reaches Redis over a host network with a measured ~100 ms p95 round trip (see [redis round trip](redis-round-trip.md)), which dominates the per-command difference.

### Memory

2,000 Organization buckets populated through the real limiters with limit 2 rpm (emission interval 30 s so light GCRA keys stay alive through the measurement), 20% receiving 3 requests and 80% receiving 1. Key names are length-matched between formats (fixed `aihub:v3:rl:org:p:xxxxxxxx<i>` against GCRA `aihub:eval:gcra:rl:org:p:<i>`) so the comparison isolates value and object overhead.

| Format              | avg `MEMORY USAGE` per key (bytes) | total key bytes (2,000 keys) | `used_memory` delta (bytes) | sample TTL (s) |
| ------------------- | ---------------------------------: | ---------------------------: | --------------------------: | -------------: |
| fixed-window hash   |                              104.0 |                      208,000 |                     303,024 |            120 |
| GCRA string         |                               72.0 |                      143,920 |                     224,552 |             30 |
| difference for GCRA |                              -32.0 |                      -64,080 |                     -78,472 |            -90 |

Per-key `MEMORY USAGE` is stable across runs and hosts: 104.0 against 72.0 bytes/key, a 30.8% reduction (32 bytes/key). The previously suggested greater-than-70% saving is not reproduced for this workload. `used_memory` deltas include allocator overhead and move between runs (297,080-311,880 bytes for fixed, 216,416-224,552 for GCRA); the per-key figure is the stable comparison. Sample TTLs show the GCRA key expiring at its TAT (30 s after one request at limit 2 rpm) while the fixed hash keeps its 120 s expiry.

### Latency, Redis CPU and commands

Allow-path workload: 1,000 keys, limit 600 rpm, 20,000 sequential consumes in a deterministic key sequence. Two passes ran in alternating format order to expose ordering noise. Refusal-heavy workload: 100 keys, limit 5 rpm, 5,000 sequential consumes.

| Scenario                 | Format       | Pass |   Ops | Allowed | Refused | p50 ms | p95 ms | p99 ms | mean ms | operations/s | Redis CPU µs/op | commands/op |
| ------------------------ | ------------ | ---: | ----: | ------: | ------: | -----: | -----: | -----: | ------: | -----------: | --------------: | ----------: |
| allow-path sequential    | fixed-window |    1 | 20000 |   20000 |       0 |  0.087 |  0.124 |  0.168 |   0.093 |        10749 |            30.4 |        6.90 |
| allow-path sequential    | GCRA         |    1 | 20000 |   20000 |       0 |  0.081 |  0.115 |  0.158 |   0.087 |        11444 |            27.0 |        4.00 |
| allow-path sequential    | GCRA         |    2 | 20000 |   20000 |       0 |  0.085 |  0.122 |  0.173 |   0.091 |        10945 |            28.3 |        4.00 |
| allow-path sequential    | fixed-window |    2 | 20000 |   20000 |       0 |  0.086 |  0.118 |  0.144 |   0.091 |        11005 |            29.5 |        6.90 |
| allow-path 8 concurrent  | fixed-window |    1 | 20000 |   20000 |       0 |  0.160 |  0.238 |  0.381 |   0.173 |        46164 |            20.1 |        6.90 |
| allow-path 8 concurrent  | GCRA         |    1 | 20000 |   20000 |       0 |  0.141 |  0.209 |  0.265 |   0.148 |        53899 |            16.1 |        4.00 |
| refusal-heavy sequential | fixed-window |    1 |  5000 |     500 |    4500 |  0.085 |  0.115 |  0.144 |   0.089 |        11207 |            29.4 |        6.96 |
| refusal-heavy sequential | GCRA         |    1 |  5000 |     500 |    4500 |  0.074 |  0.101 |  0.123 |   0.076 |        13053 |            22.9 |        3.10 |

Redis `commandstats` for allow-path pass 1:

| Format       | Command calls per operation                                                                            |                                                                                   Redis command time µs/op |
| ------------ | ------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------: |
| fixed-window | `eval=1.00`, `time=1.00`, `type=1.00`, `hmget=0.95`, `hset=1.00`, `expire=1.00`, `pttl=0.95`, `info≈0` | `eval=11.67`, `time=0.44`, `type=0.55`, `hmget=0.66`, `hset=0.78`, `expire=0.51`, `pttl=0.23`, total 14.86 |
| GCRA         | `evalsha=1.00`, `time=1.00`, `get=1.00`, `set=1.00`, `info≈0`                                          |                                          `evalsha=11.16`, `time=0.45`, `get=0.60`, `set=0.85`, total 13.07 |

The command-count reduction is deterministic: the fixed-window script runs `TIME`, `TYPE`, `HMGET`, `HSET`, `EXPIRE` plus `PTTL` when a key exists (6.90 commands/op including the outer `EVAL`); GCRA runs `TIME`, `GET`, `SET` on admission or `TIME`, `GET` on refusal (4.00 allow-path, 3.10 refusal-heavy, including `EVALSHA`). Redis command time per operation fell about 12% (14.86 against 13.07 µs/op). Client-side latency on one loopback connection is small and host-sensitive: GCRA p50 was 0.081-0.085 ms against 0.086-0.087 ms for the fixed window (about 5% lower), with p95/p99 overlapping across alternating passes; an earlier developer-machine Windows run of the same harness measured overlapping p50 ranges around 1.3-1.5 ms for both formats. At 8 concurrent workers GCRA reached 53,899 operations/s against 46,164 (16.8% higher) with 16.1 against 20.1 Redis CPU µs/op; the refusal-heavy workload reached 13,053 against 11,207 operations/s with 22.9 against 29.4 µs/op. Both formats admitted 500 of the 5,000 refusal-heavy requests on the CI runner; an earlier run where the fixed window's shifted boundary crossed admitted 571 while GCRA paced to 500. The command counts and per-key memory are the stable differences; the latency and throughput gaps are modest and were not repeatable in direction on the Windows host.

## Correctness and behavior comparison

| Aspect                    | Fixed shifted window (current)                                                                                               | GCRA prototype                                                                                                     |
| ------------------------- | ---------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| Window shape              | Fixed 60 s window per Organization, offset by `stableOffsetMs`; up to 2x limit across adjacent boundaries (ADR-0228 accepts) | Sustained `limit / 60 s`; arrival envelope `A(delta) <= B + rate * delta`; no boundary doubling                    |
| Instant burst             | Up to `limit` inside one window                                                                                              | Up to `B = limit` at once; smoother requires lowering `B`, reducing customer-visible burst                         |
| Weighted request cost     | Not represented; every request costs one count                                                                               | Integer cost 1..`B`, accounted in units                                                                            |
| Refused requests          | Still increment the window count; retry hint waits for window reset                                                          | Do not advance TAT; retry hint waits for the next conforming unit                                                  |
| State                     | Hash with `window` and `count`, `EXPIRE 120`                                                                                 | String TAT in microseconds, TTL at TAT (<= 60 s), idle-safe expiry                                                 |
| Redis work                | 6.90 commands/op allow path, 6.96 refusal-heavy                                                                              | 4.00 allow path, 3.10 refusal-heavy                                                                                |
| Memory                    | 104 bytes/key                                                                                                                | 72 bytes/key (30.8% smaller)                                                                                       |
| `RateLimit` header values | `r` = limit minus window count; `t` = time to window reset                                                                   | `r` = immediate burst capacity; `t` = time until burst full again                                                  |
| Outage                    | Fail closed `503 REDIS_UNAVAILABLE` (ADR-0192, ADR-0116)                                                                     | Same fail-closed behavior; EVALSHA recovery only on confirmed `NOSCRIPT` within deadline                           |
| Graded admission          | `consume_rate` embedded in one ordered script with retry budget and quota                                                    | Requires a `consume_gcra` rewrite preserving ADR-0057 order and quota-missing no-write path; coordinate with #1266 |
| Migration                 | Current format in production                                                                                                 | Another counter-format maintenance cutover required by ADR-0228                                                    |

## Decision

**Defer adopting GCRA for Gateway rate limiting** (ADR-0269). Keep the fixed shifted windows, existing header semantics and outage behavior. The measured savings (30.8% Redis memory per key, 2.9 fewer Redis commands per allowed request, about 12% less Redis command time, about 5% lower sequential p50 and 17% higher 8-concurrent throughput on the CI runner) are real but modest; the single-connection latency gap is host-sensitive, production round-trip latency dominates the saved command time, and no measured harm from the accepted boundary burst exists. Adopting GCRA would require a new counter format with another maintenance cutover, a combined graded-admission rewrite coordinated with #1266, and a customer-visible change to the `RateLimit` header values.

Revisit when: a measured downstream or customer impact from the boundary burst is recorded; weighted request costs or exact pacing become a requirement; Redis memory pressure at the real key population makes the 32 bytes/key difference material; #1266 or another change rewrites the combined graded-admission script anyway; or an EVALSHA script-cache path is adopted for the gateway client for other reasons.

## Issue status

The acceptance criteria of #1032 are evaluation deliverables: the per-seam inventory and GCRA definitions (this document), the atomic Redis prototype beside the current limiter (`src/modules/gateway/admission/application/gcra-rate-limit.ts`, `src/modules/gateway/admission/infrastructure/redis-gcra-rate-limiter.ts`), deterministic traces and failure-mode specs, the real-Redis harness (`scripts/ops/capacity-benchmark/probes/measure-gcra-rate-limiter.ts`), and the adopt-or-defer decision record (ADR-0269). No production behavior changed; `bun run check:changed` and `bun run verify` are the verification gates for the repository edits.
