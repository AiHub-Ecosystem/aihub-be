# ADR-0281: MFA enrollment revokes existing sessions and consumes its TOTP step

- Status: Accepted
- Date: 2026-12-26
- Approval: The owner accepted the recommendations in the #586 design grill on 2026-12-26.
- Related issue: [#586](https://github.com/AiHub-Ecosystem/aihub-be/issues/586)
- Amends: [ADR-0087](0087-totp-second-factor.md) for enrollment confirmation.

## Context

ADR-0087 already revokes durable Refresh Session families and Web Sessions when
an enabled factor is removed. Enrollment confirmation activates the factor, but
sessions issued before confirmation did not have to satisfy that factor. The
confirmation verifier also did not persist its matched TOTP step, leaving that
same step eligible for a later MFA action.

## Decision

1. Successful enrollment confirmation records the unambiguous matched TOTP step
   and revokes every active Refresh Session family and Web Session for the
   account, including the caller's session, in the same transaction as factor
   activation, Recovery Code creation, and the notification outbox write. Use
   the account-first lock order in [ADR-0107](0107-user-accounts-read-contract-and-lock-order.md).
2. Persist the matched step in the existing monotonic `lastTotpStep` watermark.
   A step consumed by confirmation cannot authorize a later TOTP-protected
   action. If confirmation rolls back, neither the watermark nor the other
   confirmation changes persist.
3. Keep the existing monotonic watermark rather than storing a set of used
   steps. If an authenticator matches a future adjacent step early, a lower
   step can be refused until the server clock reaches it.
4. Already-issued stateless User Access JWTs may remain valid for up to the
   existing 15-minute boundary in ADR-0087. Durable Refresh Sessions and Web
   Sessions are revoked as part of confirmation.

## Considered options

- Keeping pre-enrollment sessions was rejected because those sessions would
  continue without meeting the newly enabled factor.
- Revoking sessions or recording the step after the confirmation transaction
  was rejected because a partial failure could leave an enabled factor with
  usable earlier sessions or a replayable confirmation step.
- A set of consumed TOTP steps was rejected; the existing monotonic watermark
  already prevents replay. Its early-future-step edge is accepted.

## Consequences

Accounts must establish new Refresh Sessions and Web Sessions after enrollment.
Already-issued User Access JWTs keep the existing bounded lifetime. The
monotonic watermark can temporarily reject a lower step after an authenticator
code matching a future adjacent step was accepted.

## Acceptance boundaries

- The database-lane spec proves session revocation and watermark persistence
  are atomic with factor activation, Recovery Codes, and notification.
- The confirmation step is refused for later Refresh Session and Web Session
  creation, factor removal, and Recovery Code regeneration; a fresh later step
  succeeds.
- A failed confirmation transaction leaves sessions, factor state, Recovery
  Codes, notification, and the watermark unchanged.
