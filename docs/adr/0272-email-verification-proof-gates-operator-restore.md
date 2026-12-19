# ADR-0272: Email Verification Proof is durable and gates operator restore

- Status: Accepted; implemented by #2216; amends ADR-0022, ADR-0158, ADR-0210
- Date: 2026-12-19
- Related issues: [#2216](https://github.com/AiHub-Ecosystem/aihub-be/issues/2216), [#650](https://github.com/AiHub-Ecosystem/aihub-be/issues/650), [#367](https://github.com/AiHub-Ecosystem/aihub-be/issues/367), [#2127](https://github.com/AiHub-Ecosystem/aihub-be/issues/2127)
- Amends: [ADR-0022](0022-aihub-local-user-authentication.md), [ADR-0158](0158-operator-user-account-disable-and-session-revocation.md), [ADR-0210](0210-account-closure-releases-memberships.md)

## Context

Email verification was stored implicitly: an account was verified because
its status had moved `pending_verification` → `active`, and the activating
token kept `consumed_reason = 'verified'`. Operator status changes collapsed
that distinction. `user:disable` overwrote `pending_verification` with
`disabled` without recording the previous status, and consumed the open token
as `superseded`. `user:restore` then wrote `active` unconditionally, and login
accepts any `active` account. Restore therefore turned an account that never
proved its email into a working credential, and the status audit recorded the
act without the state it overwrote.

ADR-0210 decision 6 stopped restore from acting on an account still
`pending_verification`, which covers only the account that has not passed
through a disable. An account disabled from `pending_verification` carries the
same status as one disabled from `active`, so the guard cannot tell them apart.
Before that guard, restore also promoted pending accounts directly, so
`active` accounts without any verification history may already exist.

## Decision

1. **Proof is a durable column.** `user_accounts.email_verified_at` is set
   when a Verification Token activates the account, in the same update that
   writes `active`. No operator status change clears it. It is the only
   approved evidence that an account proved its email.
2. **Existing rows are backfilled from durable token history.** The migration
   sets `email_verified_at` to the earliest `consumed_at` among the account's
   tokens with `consumed_reason = 'verified'` (normalized by migration 0018).
   Accounts without one stay NULL and are unproven until a supported
   recovery resolves them.
3. **Status alone is never proof.** An account whose verification history
   cannot be established stays non-active. Neither its current status nor the
   existence of a disable event counts as evidence.
4. **Restore requires proof.** `user:restore` acts only on a `disabled`
   account with `email_verified_at` set. Without it the command refuses with
   `unverified` and changes nothing. Ordinary verified restore keeps its
   session-revocation and audit behavior unchanged.
5. **Recovery reopens verification instead of forcing active.**
   `user:resend-verification --user --actor` moves a disabled Unproven account
   to `pending_verification`, supersedes any open token, creates one new
   Verification Token, and queues its email in the same transaction, through
   the same outbox admission and recipient budget as registration and resend.
   The token carries the runtime `AIHUB_EMAIL_VERIFICATION_REQUIRES_PASSWORD`
   setting, so recovery never hands out a weaker credential than those paths
   (ADR-0123). Only accepting that token sets proof and active status. An
   account that already holds proof is refused and directed to restore; a
   closed account stays terminal; an exhausted recipient email budget changes
   nothing.
6. **The status audit records the transition.** `user_account_status_audits`
   gains nullable `from_status` and `to_status`, required for
   `user_account.disabled`, `user_account.restored`, `user_account.closed`,
   and `user_account.verification_reopened`; global acts keep them NULL.
   Rows written before this migration stay NULL.
7. **One-way database check, no trigger.** A CHECK forbids
   `email_verified_at IS NOT NULL` while the status is `pending_verification`.
   No trigger blocks an update to `active` without proof, because legacy
   active-but-unproven accounts must remain readable and recoverable rather
   than become unwritable.
8. **No automatic remediation.** Nothing disables existing `active` accounts
   without proof on deploy. `user:verification-report --actor` lists them
   read-only, and each is resolved through the recovery or a reviewed
   operator decision.

## Consequences

- A disable of a pending account is now distinguishable in the audit, and a
  restore of it is refused instead of silently skipping verification.
- Accounts disabled before this change need the recovery command when they
  genuinely verified in the past but their token history is gone.
- The backfill trusts migration 0018's `verified` label, which it gave to the
  newest consumed token of every then-active account. An account an old
  restore wrongly promoted is therefore proven by that label. This is the
  accepted residual: the only durable evidence stored is that label, and the
  alternative was treating every active account as unproven. The read-only
  report exists so an operator can still find and review active accounts with
  no proof at all.
- `pending_verification` is a participating state in registration again: a
  new registration for the same email may take the slot back, and the pending
  expiry sweep may delete it after seven days. The recovery email carries a
  24-hour link, so the operator runbook is to act promptly. The expiry sweep
  skips any pending account a status audit references, so a recovered account
  neither fails the sweep on its append-only audit nor blocks other expired
  registrations from being deleted; it waits for the operator to resolve it.
- A restore of a proven account still returns pre-disable Access JWTs to usable
  until expiry (ADR-0158), and revives no session.
