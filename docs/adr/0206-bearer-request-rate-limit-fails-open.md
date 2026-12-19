# ADR-0206: The Bearer Request Rate Limit fails open to process-local counters

- Status: Accepted; identity configuration budget placement amended by [ADR-0207](0207-identity-config-save-admission.md); Bearer spend point and known-positive revocation exception amended by [ADR-0229](0229-spend-bearer-budget-before-authoritative-reads.md) (#2298); pre-verification admission for unverified tokens added by [ADR-0253](0253-bound-user-access-jwt-verification-before-the-signature.md)
- Date: 2026-11-29
- Related issue: [#424](https://github.com/AiHub-Ecosystem/aihub-be/issues/424)
- Related: [ADR-0006](0006-redis-scoped-role-fail-open.md), [ADR-0096](0096-authentication-rate-limits-by-caller-and-address.md), [ADR-0125](0125-bounded-protection-metrics.md), [ADR-0192](0192-gateway-multi-instance-admission.md)

## Context

Only Organization API-key routes have a request rate limit. Routes on the
Bearer boundary have none, but a Self-serve User Account costs nothing to
obtain. Such an account can repeat control-plane reads, Identity Configuration
saves that fetch a caller-supplied JWKS URL, and avatar upload calls without
any rate bound.

Two Redis limiters exist. The gateway's non-graded limiter is keyed by API key
and fails closed with `REDIS_UNAVAILABLE` (ADR-0192). The Auth limiter takes
any key and fails open to bounded per-process counters (ADR-0096).

## Decision

- Every request authenticated by `UserAccessJwtGuard` spends one unit of the
  Bearer Request Rate Limit, except a token whose exact verified `(iss, jti)`
  pair this guard has already authoritatively confirmed revoked; ADR-0229 amends
  that known-positive refusal to occur before the spend. The budget is 120
  requests per minute per AIHUB User Account, whichever Organization the request
  names. The first request that discovers a revocation still spends its unit.
  A request whose token the guard does not accept has no User Account and spends
  nothing; per-address limits are #139.
- An Identity Configuration save spends one more unit from a separate budget
  of 10 per 15 minutes per User Account. The use case spends it before the
  JWKS URL is resolved or fetched, on every attempt, even one later rejected.
- Both budgets use the Auth limiter (`AuthRateLimiterPort`). A refused request
  returns `429 RATE_LIMITED` with `Retry-After`. It carries no standing
  `RateLimit` headers, because those headers state the gateway's per-key
  policy.
- Act-specific limits, such as the avatar issuance limit, the Organization
  Invitation Send Limit, and the login budgets that MFA and password change
  reuse, remain and apply in addition.

## Redis outage

The limit fails open to the Auth limiter's per-process counters with the same
budgets. During an outage each instance has its own allowance, so the
deployment-wide ceiling is the budget times the number of serving instances.
This follows ADR-0006: refusing every signed-in user during a Redis outage
costs more than a bounded rise in control-plane load. It does not conflict
with ADR-0192, which decides only the gateway's API-key limiter.

## Consequences

Adding `429 RATE_LIMITED` to existing Bearer routes is additive under the
Compatibility promise in `docs/integration-guide.md`: the error code already
exists, and clients fall back on status and `error.retryable`. It ships in a
minor release with an `Added` changelog entry, and the Customer Web BFF passes
the refusal through without being a prerequisite.

Every Bearer request adds one Redis round trip and can wait up to the Auth
limiter's command timeout before it falls back. Refusals are counted on the
existing `aihub_rejected_total{reason="rate_limit"}` series; no account
identifier appears in a label.
