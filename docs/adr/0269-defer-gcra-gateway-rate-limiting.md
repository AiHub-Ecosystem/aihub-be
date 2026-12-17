# ADR-0269: Defer GCRA for Gateway rate limiting

- Status: Accepted — GCRA deferred pending a measured boundary-burst need or a rate-limit state redesign; fixed-window scope amended by ADR-0255 (#2419)
- Date: 2026-12-16
- Related issue: [#1032](https://github.com/AiHub-Ecosystem/aihub-be/issues/1032)
- Related: [ADR-0057](0057-graded-request-order-is-a-declared-contract.md), [ADR-0113](0113-organization-and-service-retry-budgets.md), [ADR-0116](0116-post-result-grading-completion-timing.md), [ADR-0192](0192-gateway-multi-instance-admission.md), [ADR-0228](0228-gateway-rate-window-clock-and-format-cutover.md), [ADR-0255](0255-shared-capacity-across-organizations.md), [#1216](https://github.com/AiHub-Ecosystem/aihub-be/issues/1216), [#1266](https://github.com/AiHub-Ecosystem/aihub-be/issues/1266), [GCRA evaluation](../operations/gcra-evaluation.md)

## Context

The Gateway commercial rate limit uses a fixed 60-second window per
Organization, shifted by a stable per-Organization offset, evaluated against
Redis `TIME` in one Lua execution (ADR-0192, ADR-0228, ADR-0255). Sandbox also
keeps a separate 5-RPM cap per API key. Requests can cluster around an
Organization's window boundary, so up to twice the allowance can pass across
adjacent windows; ADR-0228 accepts that burst. Issue #1032 asked for an evaluation of Generic Cell Rate
Algorithm (GCRA) scheduling as an alternative, with explicitly defined
sustained-rate and burst semantics, deadline-safe Redis execution, deterministic
traces and measurements against the current limiter before any customer-visible
change.

The [GCRA evaluation](../operations/gcra-evaluation.md) inventories the rate-limit
seams and finds that only the shared Gateway fixed-window path (`RedisRateLimiter`
and the `consume_rate` function embedded in `GRADED_ADMISSION_SCRIPT`) uses this
shifted one-minute hash. The authentication, email, content-proxy and Sandbox
limits have their own window shapes and accepted outage policies, so the
prototype stays scoped to the Gateway seam.

The prototype in `src/modules/gateway/admission/application/gcra-rate-limit.ts`
and `src/modules/gateway/admission/infrastructure/redis-gcra-rate-limiter.ts`
defines GCRA in integer microseconds from Redis `TIME`: the emission interval is
`ceil(60_000_000 / limit)` microseconds, the default burst allowance equals the
minute's `limit`, and a request of cost `c` is conforming only when
`max(tat, now) + (c - 1) * T <= now + tolerance`. A refusal never advances the
TAT, so repeated refusals cannot push out an admissible request. The Redis state
is one string per Organization holding the TAT, expiring at the TAT itself; once
`now >= TAT` a missing key and a retained key evaluate identically, so expiry
cannot reopen burst allowance early. Refusals keep the existing 0-999 ms jitter
and retry hint shape.

The Redis script is executed with EVALSHA. A confirmed `NOSCRIPT` recovers
through one bounded EVAL only when the request deadline still covers the 400 ms
gateway command timeout; a timeout or lost reply is ambiguous and is never
replayed. Redis errors and unverifiable replies fail closed with retryable
`503 REDIS_UNAVAILABLE`, preserving ADR-0116 and ADR-0192. No local fallback is
enabled by the prototype.

Measured 2026-12-16 on GitHub Actions `ubuntu-24.04` (run 49764455738, 4 vCPU
Intel Xeon Platinum 8573C) against an isolated Redis 7.4.12 service container
(`MEMORY USAGE` over 2,000 keys with length-matched key names; two alternating
20,000-operation passes):

- **Memory:** 104 bytes/key for the fixed-window hash against 72 bytes/key for
  the GCRA string, a 30.8% reduction (32 bytes/key). The previously suggested
  greater-than-70% saving is not reproduced for this workload.
- **Redis work:** 6.90 commands/op for the fixed window against 4.00 for GCRA on
  the allow path (and 6.96 against 3.10 on a refusal-heavy path); Redis
  commandstats report 14.86 against 13.07 µs/op of command time, about 12% less.
- **Latency:** single-connection loopback p50 was 0.086-0.087 ms for the fixed
  window against 0.081-0.085 ms for GCRA (about 5% lower), with p95/p99
  overlapping across alternating passes; 8-concurrent throughput was 53,899
  against 46,164 operations/s (16.8% higher) with 16.1 against 20.1 Redis CPU
  µs/op. A developer-machine Windows loopback run of the same harness measured
  overlapping p50 ranges, so the sequential latency gap is host-sensitive.
  Production reaches Redis across a host network with a measured ~100 ms round
  trip ([redis round trip](../operations/redis-round-trip.md)), which dominates
  the per-command difference.
- **Correctness traces:** the pure policy spec covers the shifted-window
  boundary, burst, long-run rate, weighted costs, repeated refusals, idle
  expiry and the arrival envelope `A(delta) <= burstUnits + rate * delta`; the
  real-Redis harness confirms the burst/pacing behaviour, two-connection
  atomicity (200 concurrent requests admit exactly 60 for both formats),
  `NOSCRIPT` recovery, deadline refusal and fail-closed outage behaviour.

The default burst `B = limit` preserves an Organization's ability to spend its full
one-minute allowance at once, the same instant capacity a fixed window has; it
removes only the extra burst across a window boundary. A smoother steady pace
would require lowering `B`, which would reduce customer-visible burst capacity
and is a larger contract change. Adopting GCRA would also change the meaning of
the existing `RateLimit` header fields (immediate burst capacity remaining and
time until the burst is full again instead of fixed-window count and reset), and
would require another planned counter-format maintenance cutover under
ADR-0228 because the fixed-window hash and the GCRA string do not coordinate
consumption. The combined `GRADED_ADMISSION_SCRIPT` would need a GCRA variant
that preserves ADR-0057's rate-limit, retry-budget, quota ordering and the
quota-missing no-write path; the evaluation does not resolve the interaction
with #1266's local quota leases or change existing retry/quota controls.

## Decision

Defer adopting GCRA for Gateway rate limiting. Keep the ADR-0228 fixed shifted
one-minute windows, the existing `RateLimit` header semantics and the ADR-0116 /
ADR-0192 outage behavior. The prototype and harness remain an evaluation seam
and are not wired into any module composition root or CLI.

The measured memory and command-count reductions are real but modest, the
single-connection latency effect is small and host-sensitive, production
round-trip latency dominates the saved commands, and no measured incident or
downstream harm from the accepted boundary burst is recorded. The migration
cost — a new state format, another maintenance cutover, header semantic change,
and a combined graded-admission rewrite coordinated with #1266 — is not
justified by the measured gain today.

## Reopen when

Re-evaluate when any of these triggers is recorded:

- a measured downstream or customer impact from the boundary burst, or a
  requirement for weighted request costs or exact pacing that the fixed window
  cannot express;
- Redis memory pressure at the real key population where the measured 32
  bytes/key difference changes eviction or capacity headroom;
- #1266 local quota leases, or another change to the per-request Redis path,
  is adopted and the combined graded-admission script is being rewritten
  anyway;
- an EVALSHA script-cache path is adopted for the gateway client for other
  reasons, making the bounded `NOSCRIPT` recovery shared rather than new.

An adoption follow-up must own the header semantics decision, the combined
`GRADED_ADMISSION_SCRIPT` change preserving ADR-0057 order and the quota-missing
no-write path, the ADR-0228 maintenance cutover, and database-lane proof of
multi-instance allowance and outage behavior.

## Consequences

- Production behavior is unchanged; no migration, counter format or header
  contract changes.
- The evaluation artifacts stay beside the real limiter:
  `src/modules/gateway/admission/application/gcra-rate-limit.ts`,
  `src/modules/gateway/admission/infrastructure/redis-gcra-rate-limiter.ts`,
  their specs, and
  `scripts/ops/capacity-benchmark/probes/measure-gcra-rate-limiter.ts`.
- The `.github/workflows/gcra-evaluation.yml` workflow runs the real-Redis
  traces and comparison on an isolated Redis service on GitHub's runner, so
  the measurements can be reproduced without a developer machine; its first run
  (49764455738) produced the measurements above.
