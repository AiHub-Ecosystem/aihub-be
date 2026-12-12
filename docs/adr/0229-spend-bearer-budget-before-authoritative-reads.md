# ADR-0229: Spend the Bearer budget before the authoritative authorization reads

- Status: Accepted; residual pre-verification exposure bounded by [ADR-0253](0253-bound-user-access-jwt-verification-before-the-signature.md)
- Date: 2026-12-04
- Related issue: [#2267](https://github.com/AiHub-Ecosystem/aihub-be/issues/2267)
- Amends: [ADR-0206](0206-bearer-request-rate-limit-fails-open.md) for the Bearer spend point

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
