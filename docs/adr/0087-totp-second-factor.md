# ADR-0087: Add an optional TOTP second factor to local login

- Status: Accepted. Recovery Code regeneration was added by [#665](https://github.com/AiHub-Ecosystem/aihub-be/issues/665). Amended by [ADR-0233](0233-rotate-the-mfa-keyring-by-resealing-factors.md) for keyring rotation and unreadable seeds (#859; implemented, merging waits on AiHub-Frontend#132). Amended by [ADR-0281](0281-mfa-enrollment-revokes-existing-sessions-and-consumes-its-totp-step.md) for enrollment session revocation and TOTP step persistence (#586). Amended for the lost-response convergence of enrollment confirmation and Recovery Code regeneration (#2407).
- Date: 2026-10-10
- Related: [#467](https://github.com/AiHub-Ecosystem/aihub-be/issues/467), [#461](https://github.com/AiHub-Ecosystem/aihub-be/issues/461), [#484](https://github.com/AiHub-Ecosystem/aihub-be/issues/484), [ADR-0074](0074-transactional-email-outbox.md), [ADR-0081](0081-aihub-owned-customer-web-web-sessions.md)

## Decision

Local password login and Customer Web BFF Web Session creation support an
optional TOTP second factor. A correct password without a required code answers
`202 MFA_REQUIRED` and creates no session. The second request resubmits the
email, password, and TOTP or Recovery Code. No durable login challenge is
created; the Customer Web holds the password only in transient form memory and
clears it after completion or reset.

TOTP uses HMAC-SHA1, six digits, and 30-second steps with one adjacent step of
clock tolerance. Each account receives eight cryptographically random Recovery
Codes at confirmation. Recovery values are stored as SHA-256 hashes and are
consumed in the same database transaction that creates a Refresh Session or
Web Session, so a concurrent replay can create at most one session.

For a matched TOTP used by a durable action, PostgreSQL `clock_timestamp()`
after account-lock acquisition is authoritative. The matched step must still
be within the accepted adjacent-step window at that admission point before the
replay counter is consumed.

Enrollment requires a fresh password and returns the generated secret once.
Confirmation requires a valid TOTP and returns the Recovery Codes once. Factor
removal requires a fresh password or TOTP, deletes the factor and hashes,
revokes all durable Refresh Sessions and Web Sessions, and queues an email
notice in the same transaction. Already-issued stateless User Access JWTs can
remain valid for at most 15 minutes, matching the existing session boundary.

Encrypt TOTP secrets with AES-256-GCM using a random 96-bit nonce and
user/factor-bound authenticated data. Load a dedicated keyring from the
`auth-mfa` Vault bundle and a standalone rendered file. Keep prior key IDs
available while factors still reference them. Never log or persist plaintext
TOTP secrets or Recovery Codes.

Wrong password, TOTP, or Recovery Code produces the existing generic
`AUTH_CREDENTIALS_INVALID` response and consumes existing login limits. A
factor-change email includes only the email address and action. The new
outbox kinds are written only after the #489 unknown-kind reader is deployed;
N-1 skips unknown kinds and continues dispatching neighboring rows.

## Recovery Code status and regeneration

An AIHUB User Account can check its own MFA status and replace its Recovery
Code set through the existing MFA Bearer boundary, including the Customer Web
BFF path. Both routes send `Cache-Control: no-store`. This amendment covers
the API and the BFF contract.

- `GET /v1/auth/mfa` returns `200` with `data.enabled` and
  `data.recovery_codes_remaining`. Pending enrollment and no enrollment both
  return `false` and `0`. An enabled factor with an exhausted set returns `true`
  and `0`. For an enabled factor the same snapshot also returns an opaque
  `data.recovery_codes_version`. The version identifies the factor and its
  current set and stays stable when an individual code is consumed.
- `POST /v1/auth/mfa/recovery-codes/regenerate` requires `password`, the
  six-digit TOTP `code`, and `recovery_codes_version`. Current password and
  TOTP verification use the existing credential limits and generic credential
  failures under [ADR-0096](0096-authentication-rate-limits-by-caller-and-address.md).
  The TOTP replay protection tracked by
  [#586](https://github.com/AiHub-Ecosystem/aihub-be/issues/586) must cover
  login, factor removal, and regeneration before this route ships. A TOTP step
  accepted at login or removal cannot authorize regeneration. Refuse a code
  that matches more than one step in the tolerance window.

Regeneration follows the account-first lock order in
[ADR-0107](0107-user-accounts-read-contract-and-lock-order.md). After verifying
the proofs, the transaction rechecks the active account, password hash, and
enabled factor, then compares the version before consuming the TOTP step. A
superseded version returns `409 AUTH_RECOVERY_CODES_STALE` with no change.
This gives at most one success for two requests based on the same set,
including a later submission from a stale tab. A successful transaction
consumes the TOTP step, replaces all prior
Recovery Code hashes, advances the version, and queues one security notice
for the account's verified email. The notice names the action. Regeneration
preserves existing Refresh Sessions and Web Sessions.

The `200` response returns the eight new codes once in `data.recovery_codes`,
using the enrollment confirmation response shape. The operation uses no
idempotency replay: a lost response is never re-displayed. Instead a retry
converges on the committed state ([#2407](https://github.com/AiHub-Ecosystem/aihub-be/issues/2407)):

- A retry of `POST /v1/auth/mfa/enrollment/confirm` after a lost response finds
  the factor enabled and answers `409 AUTH_MFA_ALREADY_ENABLED` instead of the
  generic invalid-credentials refusal. The answer names the path: read
  `GET /v1/auth/mfa` and regenerate the Recovery Codes with a fresh TOTP code.
  Two confirmations that both read the pending factor before either commits
  converge the same way: one enables the factor, the other answers
  `409 AUTH_MFA_ALREADY_ENABLED` and receives no second copy of the codes.
- A retry of `POST /v1/auth/mfa/recovery-codes/regenerate` that presents the
  TOTP step its own committed replacement consumed answers
  `409 AUTH_RECOVERY_CODES_ALREADY_REGENERATED`. A superseded version that
  presents any other step keeps `409 AUTH_RECOVERY_CODES_STALE` and changes
  nothing.

Neither convergence answer discloses a secret, and both stay behind the
authenticated session of the account. The integration guide states both
behaviours.

The notice uses the existing Auth transactional outbox. Deploy the release
that adds TOTP replay protection and reads
`mfa_recovery_codes_regenerated_notification` before deploying the release
that exposes the regeneration route and writes the new kind, per
[ADR-0128](0128-persisted-values-and-vault-document-keys-are-read-before-they-are-written.md).
The earlier release skips unknown kinds and leaves their rows queued.
Customer Web `dev` must recognize `AUTH_RECOVERY_CODES_STALE` in its
error-code policy before the writer is pushed.
After commit, the Auth security recorder emits `recovery_codes_regenerated`
using the bounded log and metric from
[#368](https://github.com/AiHub-Ecosystem/aihub-be/issues/368). This work can
ship independently of the Notification Event catalog expansion in
[#615](https://github.com/AiHub-Ecosystem/aihub-be/issues/615).

## Follow-up

There is no Organization-level MFA policy in this release. Track a separate
owner/admin enforcement decision before requiring factors for privileged
Organization routes. If adopted, it should block privileged owner/admin actions
for unenrolled accounts while leaving ordinary members' account access intact
and providing an account-level recovery path. The current feature leaves all
Organization routes and roles unchanged.
