# ADR-0282: Bound failed Web Session client-secret attempts and rotate within a tier

- Status: Accepted
- Date: 2026-12-26
- Approval: The owner accepted the recommendations in the #586 design grill on 2026-12-26.
- Related issues: [#586](https://github.com/AiHub-Ecosystem/aihub-be/issues/586), [#2579](https://github.com/AiHub-Ecosystem/aihub-be/issues/2579), [#2580](https://github.com/AiHub-Ecosystem/aihub-be/issues/2580)
- Amends: [ADR-0096](0096-authentication-rate-limits-by-caller-and-address.md) for the Web Session client-secret failure budget; [ADR-0273](0273-sandbox-web-session-client-secret-is-tier-specific.md) decision 4 for later same-tier rotations.

## Context

The Customer Web Session client secret already has minimum-strength boot
validation. Failed secret attempts do not yet have a dedicated budget, and a
single accepted value requires coordinated BFF and AIHUB changes during
rotation. ADR-0096 establishes the Auth limiter's caller grouping and Redis
outage fallback. ADR-0273 forbids dual-secret acceptance for the initial
cross-tier Sandbox cutover, where accepting a Production value in Sandbox
would violate tier isolation.

## Decision

1. Give failed Customer Web Session client-secret attempts their own budget of
   20 failures per caller group per five-minute period. Count an invalid
   supplied secret on either guard route, and a missing secret only on routes
   that require one. A missing header remains allowed and uncounted on optional
   direct-caller routes. The first 20 failed attempts return `UNAUTHORIZED`;
   later invalid or required-missing attempts return `RATE_LIMITED` (429).
2. Derive the caller group from Fastify's trusted request IP using the existing
   IPv6 grouping. Ignore caller-controlled identity headers. Reuse the Auth
   limiter and its per-process Redis-outage fallback from ADR-0096. A correct
   secret succeeds even if the failed-attempt budget is full.
3. Each tier accepts its current client secret and an optional previous secret
   during a later rotation. Keep per-tier runtime bundles and environment-based
   configuration compatible with an absent previous value. Apply the existing
   minimum-strength validation to both configured values.
4. Rotate reader-first: deploy readers that accept the optional previous value,
   configure the new current value alongside the old same-tier value as
   previous, switch the BFF, verify its health, then remove the previous value.
   If the health probe fails, keep both accepted and restore the BFF to the old
   same-tier value. The previous value has no automatic expiry.
5. Same-tier overlap does not allow cross-tier acceptance. Sandbox accepts only
   Sandbox values and Production accepts only Production values. ADR-0273's
   no-overlap decision for the initial cross-tier Sandbox cutover remains in
   force.

## Considered options

- Sharing the login failure budget was rejected because the BFF client-secret
  boundary needs an independent failed-attempt budget.
- Changing the BFF and AIHUB secret at the same time was rejected because a
  deployment mismatch would refuse every affected request.
- Cross-tier overlap or an automatic timer for removing the previous value was
  rejected. Tier separation remains mandatory, and an operator must verify the
  new BFF before removing its rollback credential.

## Consequences

A caller can make 20 failed attempts in the period before further invalid
attempts are rate-limited. Correct credentials are not blocked by that budget.
A same-tier rotation temporarily keeps two credentials active, so operators
must complete the health probe and remove the previous value. Readers must be
updated before the optional configuration is written.

## Acceptance boundaries

- Route-specific missing-header behavior, the failure threshold, trusted caller
  grouping, Redis fallback, and success with a correct secret after exhaustion
  are covered by automated tests.
- Both configuration modes accept a single secret and a current/previous pair;
  tests prove overlap acceptance and reject unrelated and cross-tier secrets.
- The operator runbook gives the reader-first rollout, health probe, rollback,
  and previous-value removal sequence.
