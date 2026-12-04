# ADR-0224: Password change cancels unused Verification Sign-in capabilities

- Status: Implemented; production verification pending (#2170)
- Date: 2026-12-04
- Related: [#2170](https://github.com/AiHub-Ecosystem/aihub-be/issues/2170), [#437](https://github.com/AiHub-Ecosystem/aihub-be/issues/437)
- Amends: [ADR-0160](0160-password-change-preserves-the-current-session.md) (password-change containment), [ADR-0054](0054-verification-sign-in-bound-to-signup-browser.md) (deferred sign-in across password change)
- Builds on: [ADR-0081](0081-aihub-owned-customer-web-web-sessions.md) (one claim for either session kind)

## Context

Email Verification and Verification Sign-in are separate outcomes. An already
verified token can retain an unused sign-in capability for its bound browser.
Revoking sessions alone leaves that capability able to create fresh renewable
access after password change. Password reset already cancels it; password change
needs the same containment boundary alongside ADR-0160's current-session exception.

## Decision

1. A successful authenticated password change atomically cancels every unused
   pre-change Verification Sign-in capability with the password update,
   reset-token invalidation, other-session revocation and safe notification.
   Transaction rollback preserves all of them. Password reset and password change
   use the same cancellation statement.
2. The current session is the identity in the caller's verified User Access JWT.
   Exclude it from revocation without requiring that its durable session remain
   live or reviving a revoked session. Success can leave zero live sessions. A
   live caller session created by Verification Sign-in has the same exception.
3. Cancellation preserves ordinary verification acknowledgement. An already
   verified, unexpired token on an active account retains the verification-only
   outcome, including with matching Signup Browser Binding, without new session
   credentials. Validation, expiry, account-status and MFA rules remain unchanged,
   as does ordinary deferred sign-in outside this containment.
4. Retain account-lock serialization and response behavior. If password change
   commits first, the old capability cannot create a Refresh Session or Web
   Session. If an unrelated verification claim commits first, password change
   revokes its session, but browser verification may still mint and return a User
   Access JWT afterwards. Its configured lifetime starts at issuance, not at
   password change. The revoked session cannot renew access. An already-revoked
   opaque Web Session token cannot restore access through a new exchange.
   Immediate JWT invalidation, an issuance recheck or a transaction-to-response
   fence would be separate policy changes.
5. The guarantee applies only to changes handled by fixed code. No deployment-time
   sweep or historical remediation is included. Mixed-version requests reaching
   an older writer, and subsequent changes after rollback to that writer, retain
   the gap until capability expiry or another containment operation.

## Storage and compatibility

Reuse password reset's existing `signed_in_at` marker for every verified, bound,
unclaimed token on the account, regardless of expiry. This marker means that the
capability is unavailable, not that a sign-in necessarily occurred. Open tokens
are untouched by password change: they cannot verify an already-active account.
Password reset continues superseding open tokens separately.

No schema, enum, JWT claim, configuration or response-contract change is needed.
Existing readers treat a non-null marker as claimed and return acknowledgement
only. This reuses an established persisted representation rather than adding an
ADR-0128 reader-first rollout. It does not make an older password-change writer
perform cancellation, and is not evidence of the currently deployed release.

## Consequences

The boundary removes renewable access from old verification capabilities without
changing global login/session policy. It deliberately accepts the short-lived JWT
tail, including a JWT issued after password change by a claim that committed
first. Implementation and local verification do not establish production rollout;
issue #2170 remains open until its production evidence is available.
