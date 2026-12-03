# ADR-0175: Make Signed User Assertions single-use per Organization and environment

- Status: Accepted (per [#280](https://github.com/AiHub-Ecosystem/aihub-be/issues/280); the referenced ADR file was absent from this checkout)
- Related issue: [#280](https://github.com/AiHub-Ecosystem/aihub-be/issues/280)
- Amends: [ADR-0006](0006-redis-scoped-role-fail-open.md) Auth & authorization outage behavior
- Related: [ADR-0004](0004-signed-user-assertions-jwks.md), [ADR-0053](0053-optional-user-identity-verification.md), [ADR-0191](0191-organization-identity-issuer-control-and-release.md)
- Related: [#2233](https://github.com/AiHub-Ecosystem/aihub-be/issues/2233)

## Context

A valid Signed User Assertion identified its End-User but was not remembered
after verification. Anyone who captured it could submit it again before expiry,
including through another operation or another API key belonging to the same
Organization. Process-local replay state would also allow another application
instance to accept the same assertion.

## Decision

After verifying the signature, validate every existing claim, using Redis
`TIME` for the temporal claims, then reserve a one-time marker in that Redis
before controller work. The application host clock is not authoritative for
assertion validity or replay-marker retention. Scope the marker to the
Organization, request environment, and assertion `jti`; the API key and
operation do not change that scope. A Lua script checks Redis `TIME` and
atomically runs `SET NX EXAT` through `exp + 60 seconds`, covering the
verifier's accepted clock-skew window. A marker whose deadline has already
arrived is refused.

If Redis cannot provide its time or confirm the reservation, refuse with
retryable `503 IDENTITY_PROVIDER_UNAVAILABLE` before controller work. Redis's
host clock is the shared wall-clock authority for both claim checks and marker
expiry; the guarantee assumes that clock advances normally.

Preserve the existing audiences: Production accepts `aihub`, and Sandbox
accepts `aihub:sandbox`. A duplicate `jti` returns `401 INVALID_USER_IDENTITY`.
Keep the marker after later body validation, admission, or downstream failure.
If Redis errors, times out, or otherwise cannot confirm reservation, refuse
with retryable `503 IDENTITY_PROVIDER_UNAVAILABLE`; do not fall back to local
state. Declared User IDs and other credential types are unchanged.

Callers mint a fresh assertion with a fresh `jti` for every HTTP attempt,
including retries. For an operation that supports idempotency, reuse its
`Idempotency-Key` across retries while never reusing the assertion.

This is a narrow exception to ADR-0006's zero-Redis authorization boundary:
Redis holds only ephemeral replay-protection state, not durable identity data.

## Consequences

- A captured assertion can authorize at most one request across application
  instances, operations, and API keys for its Organization and environment.
- A Redis restart, restore, flush, or other loss of marker state can permit a
  still-valid assertion to be accepted again until the end of its validity
  window. The system does not guarantee replay prevention after Redis loses
  that state.
- An attacker holding both the assertion and a matching API key may win the
  first-use race. Single-use enforcement cannot identify which holder is
  legitimate.
- A caller must mint a new assertion after any failed HTTP attempt, even when
  the request did no downstream work. A retryable 503 does not prove whether a
  timed-out reservation reached Redis; fail closed and retry with a fresh
  assertion.
- An application-host clock correction cannot reopen an assertion after its
  Redis marker expires while Redis time advances normally. A correction to
  Redis's own host clock is outside this guarantee; Redis state loss remains
  the separate accepted exception above.
- No production deployment or production behavior is authorized or evidenced
  by this implementation record.

## Acceptance boundaries

- A valid assertion succeeds once; reuse returns `401 INVALID_USER_IDENTITY`
  without a second protected operation.
- Concurrent requests with the same Organization, environment, and `jti` admit
  at most one request.
- Reuse across API keys and operations is rejected; equal `jti` values in
  another Organization or environment remain independent.
- Invalid signatures, claims, issuers, audiences, and expired assertions are
  rejected before consuming replay state.
- A body or downstream failure after reservation does not release the marker.
- Redis refusal or uncertainty returns retryable `503
IDENTITY_PROVIDER_UNAVAILABLE` before protected controller work.
- Deterministic verifier and public Speaking-job HTTP tests advance the
  application and expiring marker-store clocks independently. They cover a
  stable-clock control, the two-second application rollback before expiry,
  expiry itself, and the original post-expiry replay window without sleeps
  or OS-clock changes. A separate Redis-backed lane checks the atomic script,
  absolute deadline and refusal after the deadline passes before reservation.
