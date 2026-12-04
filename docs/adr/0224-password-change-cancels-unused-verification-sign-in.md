# ADR-0224: Password change cancels unused Verification Sign-in capabilities

- Status: Accepted; implemented, production verification pending (#2170)
- Date: 2026-12-04
- Related: [#2170](https://github.com/AiHub-Ecosystem/aihub-be/issues/2170), [#437](https://github.com/AiHub-Ecosystem/aihub-be/issues/437)
- Amends: [ADR-0160](0160-password-change-preserves-the-current-session.md) (password-change containment), [ADR-0054](0054-verification-sign-in-bound-to-signup-browser.md) (deferred sign-in across password change)
- Builds on: [ADR-0081](0081-aihub-owned-customer-web-web-sessions.md) (one shared claim for either session kind)

## Context

Email Verification and Verification Sign-in are separate outcomes. An already
verified token can retain an unused sign-in capability for its bound browser.
Revoking existing sessions during password change leaves that capability able
to create fresh renewable access. Password reset already cancels it; password
change needs an explicit containment boundary alongside ADR-0160's current
session exception.

## Decision

1. A successful authenticated password change atomically cancels every unused
   pre-change Verification Sign-in capability with the password update,
   reset-token invalidation, other-session revocation and safe notification.
   The old capability cannot create a Refresh Session or Web Session. A
   transaction rollback preserves the password and verification capabilities.
2. The current session is the session identified by the caller's verified User
   Access JWT. Password change excludes that identity from revocation, without
   adding a requirement that its durable session remain live or reviving a
   revoked session. Consequently, success does not promise exactly one live
   session remains. A live caller session created by Verification Sign-in has
   the same exception as any other caller session.
3. Cancelling sign-in preserves ordinary verification acknowledgement. An
   already-verified, unexpired token on an active account can still receive the
   normal verification-only acknowledgement, including with its matching Signup
   Browser Binding, but receives no new session credentials. Existing request
   validation, expiry, account-status and MFA rules still apply. Ordinary
   deferred sign-in outside password-change containment remains available.
4. The guarantee applies to successful changes handled by the fixed code. This
   change includes no deployment-time sweep or retroactive cancellation for
   password changes handled by older code. Historical remediation is a separate
   decision. An outstanding capability from such a change can remain usable
   until its token expires or another applicable containment operation cancels
   it.
5. Concurrent password change and Verification Sign-in retain their existing
   account-lock serialization. If password change commits first, the old
   capability can only receive the permitted verification acknowledgement,
   without session credentials. If an unrelated claim commits first, password
   change revokes its session without changing the verification flow's existing
   response behavior. Browser verification may therefore mint and return a User
   Access JWT after password change commits. Its configured lifetime runs from
   issuance, not from password change; revocation prevents session renewal but
   does not invalidate that JWT immediately. Returning an already-revoked opaque
   Web Session token likewise does not restore its durable session. This change
   adds no new session recheck or transaction-to-response fence.

## Consequences

The boundary removes renewable access from old verification capabilities while
preserving verification acknowledgement and the accepted short-lived User
Access JWT tail, including late issuance by a verification flow whose claim
committed first. This is a renewable-access boundary, not a promise that no JWT
can be issued or used after password change commits. It does not introduce a new
global login or session policy.

During mixed-version operation, a password change handled by an older writer
does not acquire this guarantee. Rolling back to that writer also removes the
guarantee for subsequent changes it handles. Implementation is not evidence
that the fix is deployed; production verification is tracked in #2170.
