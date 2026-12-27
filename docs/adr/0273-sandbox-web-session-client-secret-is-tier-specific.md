# ADR-0273: Sandbox Web Session client secret is tier-specific

- Status: Accepted; amends [ADR-0244](0244-sandbox-is-its-own-deployment-secret-realm.md) decision 6 (#2375); later same-tier rotations amended by [ADR-0282](0282-bound-web-session-client-secret-attempts-and-rotate-within-a-tier.md) (#2580)
- Date: 2026-12-20
- Approval: The owner accepted the Q1–Q29 recommendations in issue #2375's design grilling on 2026-12-20.
- Related issue: [#2375](https://github.com/AiHub-Ecosystem/aihub-be/issues/2375)
- Amends: [ADR-0244](0244-sandbox-is-its-own-deployment-secret-realm.md), decision 6.
- Amended 2026-12-27 ([AiHub-Frontend#159](https://github.com/AiHub-Ecosystem/AiHub-Frontend/issues/159)): the Production Customer Web also holds the Sandbox value, under its own variable name, because its demo pages call the Sandbox host. A rotation updates Vault and both BFF services. Each tier still accepts only its own value.

## Context

ADR-0244 isolated the Sandbox Deployment secret realm but kept the Web Session
client secret as a named exception. The Customer Web BFF shared that value with
Production and could not change it during the original cutover. The exception
leaves a credential issued for Production usable against the Sandbox Web Session
routes.

The Customer Web BFF reads `AIHUB_WEB_SESSION_CLIENT_SECRET` at runtime. The
value is not part of its image or browser bundle. The Sandbox BFF therefore has
to run as a separate runtime service with its own value while using the same
frontend image as Production.

## Decision

1. `secret/aihub/sandbox/web-session` holds a random value different from
   `secret/aihub/production/web-session`. The value is at least 32 random bytes
   and stays out of source control, GitHub Actions, images, logs and issues.
2. The Sandbox Customer Web BFF runs as a separate `frontend-sandbox` service.
   It uses the existing `AIHUB_WEB_SESSION_CLIENT_SECRET` runtime variable from
   a host secret file. Production keeps its existing `frontend` service and
   value.
3. An operator generates one Sandbox value and provisions that same value to
   the Sandbox Vault bundle and the Sandbox BFF host secret file. Vault is the
   canonical record; the host file is the BFF's runtime delivery surface.
4. The cutover is a coordinated maintenance window. The operator stages the
   Sandbox BFF configuration, recreates and health-checks that service, renders
   and restarts the Sandbox AIHUB realm, then runs the positive and negative
   authentication probes. There is no dual-secret acceptance period.
5. The Sandbox rejects the Production value on its Web Session routes while
   Production continues to accept its own value. The cross-site CSRF tokens
   derived from the client secret ([ADR-0157](0157-cross-site-bff-csrf-contract-for-the-refresh-cookie.md))
   become invalid for Sandbox, so affected holders sign in again.
6. A failed cutover is repaired forward with a new or retained Sandbox value
   and a matching BFF/Vault pair. Rolling back to the old shared value is not an
   accepted recovery because it recreates the ADR-0244 exception.
7. Completion requires evidence that the two Vault values differ, Sandbox
   login succeeds with the new value, Sandbox rejects the Production value,
   Production login still succeeds, and the Sandbox Vault smoke check denies
   every Production path. The operator records only statuses, request IDs,
   timestamps, hashes or equality results, and deployment identifiers.

## Consequences

- No AIHUB application code or public API contract changes are required. The
  change is Vault, Customer Web runtime configuration and coordinated
  deployment documentation.
- The cutover needs a short maintenance window because changing the BFF and
  Sandbox AIHUB value one at a time would produce authentication failures.
- The Sandbox BFF and Vault hold the same credential in two operational
  delivery surfaces. The value remains secret in both and is never copied into
  a repository or image.
- The downstream credentials named by ADR-0244 decision 6 remain exceptions
  until their own follow-up issues replace them.
