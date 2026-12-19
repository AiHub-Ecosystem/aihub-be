# ADR-0229: Spend the Bearer budget before the authoritative authorization reads

- Status: Accepted; known-positive revocation exception amended in this record by #2298; Bloom-filter misses remain untrusted per ADR-0152; residual pre-verification exposure bounded by [ADR-0253](0253-bound-user-access-jwt-verification-before-the-signature.md)
- Date: 2026-12-04
- Related issue: [#2267](https://github.com/AiHub-Ecosystem/aihub-be/issues/2267), [#2298](https://github.com/AiHub-Ecosystem/aihub-be/issues/2298)
- Amends: [ADR-0206](0206-bearer-request-rate-limit-fails-open.md) for the Bearer spend point; [ADR-0150](0150-revoke-individual-user-access-jwts.md) for the known-positive revocation lookup exception

## Context

ADR-0206 requires `UserAccessJwtGuard` to spend the Bearer Request Rate Limit
after token verification and before authorization. The implementation spent it
after the account-status read and the revocation read, so every request with
an otherwise valid credential paid both PostgreSQL reads before learning it was
over budget.

A probe of 125 sequential requests with one valid credential measured 120
admitted, 5 refused, and — for the five refused requests too — 125 JWT
verifications, 125 account-status reads and 125 revocation reads. Rejected
traffic therefore keeps consuming shared database capacity at the incoming
request rate, which is the overload path Google SRE warns about in _Handling
Overload_.

ADR-0206 also says a request whose token the guard "does not accept" spends
nothing, without defining acceptance. The code read that as full
authentication, including the two durable reads.

## Decision

- The guard spends the Bearer unit immediately after the token verifies and,
  when the scheme is DPoP, after the proof verifies and its replay claim
  succeeds. It spends before the account-status read, the revocation read and
  caller binding.
- "Accepted" in ADR-0206 means the token verified and, when presented, the
  proof verified. A token whose account is disabled or missing, or whose `jti`
  is revoked, is an accepted credential: the request is refused later and the
  spent unit is not refunded.
- The budget stays 120 requests per 60 seconds per AIHUB User Account, keyed by
  the verified `sub`. A refusal is still `429 RATE_LIMITED` with `Retry-After`,
  is still counted on `aihub_rejected_total{reason="rate_limit"}`, and still
  falls back to the Auth limiter's bounded per-process counters during a Redis
  outage.
- The identity configuration save budget of ADR-0207 is untouched: it lives in
  `IdentityConfigSaveGuard`, which runs behind this guard, so a request this
  guard rejects still spends no save budget.

## Consequences

A request the budget refuses performs no authoritative read and never reaches a
controller. JWT verification, and DPoP proof verification plus its replay
claim, still run once per refused request. That residual pre-authentication CPU
exposure is bounded by the ingress protections owned by #455 and #575, not by
this budget.

Refusal ordering changes. A request over budget now receives `429` even when
its account is disabled, missing, or its token revoked, where it previously
received `401`. The account-state and revocation checks still gate every
request admitted to a controller.

A revoked token can still spend its account's budget, because revocation is
checked after the spend. Every credential of that account shares the budget, so
this grants no access; it is accepted as the cost of a refusal path with zero
durable reads.

The guard specs assert the bound directly. The unit regression drives 125
sequential requests and requires 120 admitted, 5 refused, 125 verifications,
120 account-status reads, 120 revocation reads and 125 spends; the DPoP
regression requires the same reads with 125 JWT and 125 proof verifications.
Guard specs pin the changed refusal ordering: an over-budget disabled account
or revoked token receives `429`. The HTTP boundary spec proves a refused
request answers `429` without the status read or the handler's username read,
that another account keeps its allowance, and that window rollover restores
admission.

The measurement is test-level. No production metric separates JWT verification
from authoritative reads; `aihub_user_access_token_use_total` still counts
post-verification token use and `aihub_rejected_total{reason="rate_limit"}`
counts refusals.

## Amendment (2026-12-19, #2298)

### Context

Issue #2298 found that repeated requests with a revoked token continued to
consume the account's budget and repeat its authoritative lookup after the first
revocation result. A controlled code-level probe recorded in
[#2298 comment 7487920101](https://github.com/AiHub-Ecosystem/aihub-be/issues/2298#issuecomment-7487920101)
observed two spends and two revocation reads for two sequential requests; this
is not production measurement. The amendment changes only the known-positive
revocation refusal path below; the original spend-before-read order remains for
cache misses.

### Decision

- After JWT verification and, for DPoP, proof verification and replay
  acceptance, the guard checks a process-local positive-only revocation cache.
  A hit for the exact verified `(iss, jti)` pair is refused with `401` before
  Bearer spend or authoritative reads. On a miss, the original spend-before-read
  decision above remains in force.
- The cache belongs to one `UserAccessJwtGuard` instance, holds at most 10,000
  positive `(iss, jti)` results, and evicts the oldest inserted result first.
  Hits do not change FIFO order. It stores only a positive result after Postgres
  confirms revocation; it never caches a negative result (#1954) or account
  status (#1617).
- An entry expires at `verified.validUntil`, the verifier's effective validity
  deadline (`exp` plus the configured 60-second clock-skew allowance). An
  expired entry is a miss and is removed when observed; untouched expired
  entries remain bounded by the fixed capacity.
- The first request on a guard instance that discovers a revoked token still
  spends one unit and performs the account-status and revocation reads. A
  repeated sequential request after that positive result is cached returns
  `401` without another spend or authoritative read, leaving the same account's
  other tokens the remaining allowance. Each serving instance has its own
  cache, so each may spend once on first observation.
- A cached positive result does not skip JWT verification or DPoP proof/replay
  checks. No separate cache-hit rate limit is introduced; residual verification
  load remains subject to existing ingress controls, not the per-account
  Bearer budget.
- Concurrent cache misses that arrive before the first positive result is
  stored can still each spend and read. This amendment bounds sequential
  repeats, not that in-flight burst.

### Consequences

The #2298 regressions prove that repeated revoked-token requests spend and read
once per guard instance, a valid sibling can use the remaining allowance, and
DPoP proofs continue to be checked on each request. Cache hits return `401`
without consulting account status or revocation state; an over-budget cache
miss still returns `429` before either authoritative read.

The process-local cache is volatile and not synchronized across guard
instances. Restart, FIFO eviction, or a concurrent miss can therefore cause a
later spend and authoritative lookup; Postgres remains the revocation source of
truth. The cache does not change token acceptance or the verifier's expiry
policy.
