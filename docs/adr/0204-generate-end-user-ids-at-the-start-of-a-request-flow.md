# ADR-0204: Generate End-User IDs at the start of a request flow

- Status: Accepted. Implemented by #2083; conditional-requirement documentation published by #2085.
- Amends: [ADR-0053](0053-optional-user-identity-verification.md)
- Related: [ADR-0007](0007-postgres-idempotency-no-distributed-locks.md), [ADR-0140](0140-tenant-identity-is-the-organization-and-end-user-id-pair.md)

## Context

Some Production integrators use AIHUB from a backend that does not manage
learner accounts. They need to submit work without assigning an End-User ID.
Writing retries and Speaking ownership checks still need a stable identity.

## Decision

- For a Production Organization without an active Identity Configuration,
  selected start routes may proceed with an omitted `X-User-Identity`. The API
  key still authenticates the Organization and must carry the route's scope.
- The start routes are Writing grading and exercises, Writing chart upload
  creation, synchronous Speaking question grading in both majors, and Speaking
  Audio upload creation. Speaking JSON grading can start with a catalogue
  sample. A retained recording already has an owner and requires its ID.
  Authenticated requests with a supplied identity use the existing rules.
- When AIHUB assigns an ID, it returns it in the response header
  `X-User-Identity`. The integrator can reuse that value in the same request
  header for later steps. Upload refresh and completion, Speaking job
  submission and polling, aggregation, and stored-result reads still require
  the same End-User ID and enforce the existing ownership checks.
- For an operation with an idempotency key, the generated ID is stable for
  the same Organization, Environment, operation, and normalized key. This
  preserves the request fingerprint and replay across API-key rotation. A
  start without an idempotency key receives a random ID.
- Generated IDs follow the existing declared-mode trust boundary. The
  deterministic ID is an identifier, and the API key remains the credential.
  Active Identity Configuration always requires a Signed User Assertion.
  A malformed supplied identity is rejected, and a configuration-read failure
  returns `503 IDENTITY_PROVIDER_UNAVAILABLE`.

## Release

Ship runtime acceptance before publishing that clients may omit the header.
Keep the required header in the customer guide and OpenAPI while the normal
rollback target still rejects its absence. Once the deployed release and its
rollback target both support omission, publish the conditional requirement
and response header on the start routes in both supported API majors.
See the [release rollback policy](../operations/deploy-vps.md).
