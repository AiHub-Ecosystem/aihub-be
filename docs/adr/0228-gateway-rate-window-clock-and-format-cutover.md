# ADR-0228: Use Redis time for Gateway rate windows and gate the counter format cutover

- Status: Accepted; Organization RPM scope and counter key amended by [ADR-0255](0255-shared-capacity-across-organizations.md) (#2419); implementation locally, production rollout pending
- Date: 2026-12-04
- Approval: User approval of Q1–Q8 recommendations in the #2243 grill.
- Related issue: [#2243](https://github.com/AiHub-Ecosystem/aihub-be/issues/2243)
- Amends: [ADR-0192](0192-gateway-multi-instance-admission.md) (rate-window clock and storage), [ADR-0085](0085-per-tier-blue-green-cutover.md) (maintenance for a rate-counter format transition)

## Context

Ordinary rate limiting and Graded admission share Redis counters but select
their bucket using application `Date.now()`. Hosts with different clocks can
therefore spend different counters for the same API key at the same instant.
This conflicts with ADR-0192's aggregate allowance across application instances.

The Redis specification's fixed-window policy remains appropriate, including
per-key offsets and retry jitter. Its application-clock example and "No Lua"
assumption in section F.2 are superseded by this decision. The local implementation uses shared Redis Lua; production rollout and
verification remain separate.

## Decision

### Window and clock

Keep fixed 60-second windows and the existing stable per-key offset. The
allowance applies to one such shared window, not to every rolling 60-second
interval. The possible burst of twice the allowance across adjacent windows
remains accepted.

Both admission paths derive the rate bucket and reset from Redis server time.
Application host clock skew and backward or forward clock steps must not
reopen or prematurely reset the shared allowance. Redis server time is
trusted; Redis host clock steps and failover to a primary with a different
clock are outside #2243's guarantee. Monthly quota and other time-based
policies retain their existing clocks and behavior.

The aggregate allowance guarantee assumes Redis retains the rate state.
Deletion, eviction, or a restart that loses the counter can reopen allowance,
as the existing lost-key fault test already records. #2243 does not make rate
state durable or reconstruct it from usage. A missing key retains fresh-counter
semantics; malformed retained state and an unavailable Redis remain failures
that must refuse admission.

Reset hints describe the authoritative window's remaining duration. A
rate-limit refusal adds the existing 0–999 ms jitter, so consistency does not
require identical retry values across requests. Redis failures and
unverifiable decisions retain retryable `503 REDIS_UNAVAILABLE` and the
existing outage jitter; no local counter admits a request.

### Atomic rate state

Each admission evaluation reads Redis `TIME`, derives the bucket and reset
using the existing offset, and updates the rate counter in one Lua execution.
Both paths share that rate-window implementation. Graded admission retains
its rate-limit, retry-budget, and quota ordering, including the no-write path
when a required quota counter must first be rebuilt.

Store the current window index and count in a hash at one stable key per API
key, `aihub:v2:rl:<keyId>`, with a 120-second expiry. Only rate-counter keys
change namespace. Declare every accessed key through `KEYS`; do not construct
time-dependent Redis key names inside Lua. Return the count and remaining
duration from the same execution. Application time does not derive or adjust
the rate-window result. Malformed state or an unverifiable result fails
closed instead of silently clearing consumption.

### Format transition and rollback

Legacy per-window string counters and the new stable hash do not coordinate
consumption. A tier must not admit requests through both formats concurrently.
Use a planned maintenance transition per tier rather than a bridge release.

1. Gate every public business API route of the tier being changed, including
   Bearer and API-key routes, with a retryable `503` maintenance response. Keep
   health and readiness available for candidate verification and leave the
   other tier serving. Let admitted work drain.
2. Confirm every process capable of writing the outgoing rate-counter format
   has stopped, including outstanding work that could still reach admission.
3. Wait at least 120 seconds measured against Redis time after the final
   outgoing writer stops. The elapsed interval lets its rate counters expire;
   it is not the complete maintenance-duration budget.
4. Verify the incoming release and format, then reopen the business API gate
   only through that format. Do not flush Redis or reset unrelated state.

Apply the same maintenance boundary when rolling back across formats. Normal
blue-green deployment and rollback must refuse a format transition unless
the guarded maintenance procedure is in effect. A gate failure or uncertain
writer/transition state must not reopen admission. This is a scoped exception
to ADR-0085's ordinary serving overlap; it does not authorize a deployment.

## Verification

Run two independent Node processes using the real rate-limiter and
graded-admission adapters against shared test Redis. Mix both paths for one
API key while application clocks disagree and step backward or forward.
Prove one aggregate allowance per fixed window, authoritative reset durations,
valid retry jitter, and fail-closed behavior when Redis cannot verify a
decision. Clock control belongs only in the test harness. HTTP tests cover
public headers and error mapping separately; two full Nest applications are
not required for every clock scenario.

The implementation must also prove that deployment and rollback cannot serve
both counter formats or reopen before writer shutdown and the expiry wait.
Cover maintenance on both Bearer and API-key routes, health/readiness access,
and isolation from the other tier. The lost-rate-key fault test must retain
its explicit allowance-reset limitation rather than claim data-loss safety.
Local verification covers the two-process Redis proof, adapter/HTTP/fault
regressions, and guarded deploy/rollback boundaries. The maintenance gate is
also exercised through real nginx HTTP. The operational sequence and uncertain
transition recovery are documented in the
[deployment runbook](../operations/deploy-vps.md#rate-counter-format-maintenance-2243).
Production rollout and verification remain pending.

## Alternatives and consequences

- A separate Redis `TIME` round trip adds latency and separates time selection
  from the counter decision; use the atomic script instead.
- A rolling-window algorithm changes the accepted burst policy and is not
  needed to repair application clock divergence.
- A bridge across releases can avoid planned maintenance but requires another
  coordination protocol and rollout/rollback proof. Accept the interruption
  for this format transition rather than maintain that protocol.
- The tier-wide business API gate interrupts Bearer operations as well as
  API-key traffic. This avoids maintaining a separate edge classification of
  API-key routes for a one-time format transition.
- Rollback to the legacy implementation restores its application-clock
  limitation. It is recovery from the release, not proof that #2243 remains
  fixed after rollback.
