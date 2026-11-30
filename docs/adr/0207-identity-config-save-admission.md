# ADR-0207: Count identity configuration save attempts before HTTP validation

- Status: Accepted
- Date: 2026-11-29
- Related issue: [#424](https://github.com/AiHub-Ecosystem/aihub-be/issues/424)
- Amends: [ADR-0206](0206-bearer-request-rate-limit-fails-open.md) for identity configuration save admission

## Context

ADR-0206 places the additional identity configuration save budget in the save
use case and requires every authenticated attempt to count, including attempts
later rejected. These requirements conflict at the current HTTP boundary:
Organization id pipes, body validation and conditional-header validation can
reject a save before the typed use case is called. Counting only in that use
case would leave malformed attempts outside the tighter budget.

## Decision

Spend the identity configuration save budget in `IdentityConfigSaveGuard`,
applied only to the identity configuration `PUT` route. The controller's User
Access JWT guard must finish authentication first; the method guard then
consumes one `identity_config_user` unit before pipes, controller validation,
Organization authorization or any JWKS resolution or fetch.

The budget remains 10 attempts per 15 minutes per verified User Account across
Organizations. Malformed bodies, invalid Organization ids and conditional
headers, authorization denials and conflicts count. Reads and requests whose
User Access JWT guard rejects do not spend the save budget. A refused save
returns the existing rate-limit error and performs no JWKS fetch.

The base Bearer budget, limiter port, bounded process-local fallback and
rejection metric remain as specified by ADR-0206. Identity consumes the Auth
limiter through its published port and public helper facade.

## Consequences

The typed save use case receives validated application input and does not
consume the same budget a second time. Any future transport or other entry
point invoking that use case must apply equivalent authenticated admission
before validation and before it invokes the use case.

HTTP tests exercise malformed input, authorization denial, cross-Organization
counting, expiry and refusal before a JWKS fetch at this boundary.
