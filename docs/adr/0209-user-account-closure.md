# ADR-0209: User Account closure

- Status: Accepted. [ADR-0210](0210-account-closure-releases-memberships.md) amends membership release and closure reasons. [ADR-0213](0213-resumable-user-account-erasure.md) amends identity erasure sequencing and the outbox guarantee. [ADR-0214](0214-erase-closed-account-avatars-at-origin.md) amends Avatar erasure. [ADR-0216](0216-redact-ownership-transfer-audit-detail.md) amends audit redaction. [ADR-0263](0263-restores-re-apply-restrictive-security-acts-from-an-off-database-journal.md) amends restore of closures and erasures (§10). Follow-up implementation is tracked under #652–#656.
- Date: 2026-11-30
- Related issues: [#649](https://github.com/AiHub-Ecosystem/aihub-be/issues/649), [#288](https://github.com/AiHub-Ecosystem/aihub-be/issues/288), [#281](https://github.com/AiHub-Ecosystem/aihub-be/issues/281), [#380](https://github.com/AiHub-Ecosystem/aihub-be/issues/380), [#1034](https://github.com/AiHub-Ecosystem/aihub-be/issues/1034)
- Amends: [ADR-0158](0158-operator-user-account-disable-and-session-revocation.md), for the `closed` status, `user:restore`, and the status audit
- Leaves unchanged: [ADR-0035](0035-organization-audit-trail-boundary.md) and [ADR-0023](0023-thirteen-month-usage-retention.md)

## Context

A person cannot close an AIHUB User Account today, and an operator can do it
only with hand-written SQL. The schema decides what "close" can mean: the
Organization audit trail, the status audit, the Avatar audit, membership, and
API-key attribution all reference `user_accounts` with `ON DELETE RESTRICT`,
and the two audit tables refuse deletes. A closed account therefore keeps its
row and stops identifying a person.

`disabled` already exists ([ADR-0158](0158-operator-user-account-disable-and-session-revocation.md)).
It is reversible incident containment: `user:restore` brings the account back.
Closure must not be reachable by that command once the account is anonymized.

Facts this decision relies on, as of HEAD `23fa11f3f`:

- The Organization Audit Read and the API-key list resolve usernames by an inner
  join to `user_accounts` at read time, so a changed username appears in every
  past event the account caused.
- Registration and login accept usernames matching
  `^[a-z0-9][a-z0-9._-]{2,31}$`; the column itself only checks length 3–32.
- Off-host Postgres backups (#281) run hourly. R2 lifecycle rules keep 48
  hourly dumps, 30 days of daily dumps, and 365 days of monthly dumps. RPO is
  about one hour.
- The Email Outbox does not atomically exclude a concurrent revocation after
  the final credential check before provider handoff (#1034).
- At that revision, User Accounts were assumed to live only in the Production
  control-plane database. The runtime binding used by self-closure also writes
  Sandbox account rows. The 2026-12-04 amendment to
  [ADR-0213](0213-resumable-user-account-erasure.md#retry-from-the-closure-tier)
  corrects this assumption and places recovery in the closure's tier (#2214).

## Decision

### 1. `closed` is its own terminal status

Local Account Status gains `closed` beside `pending_verification`, `active`, and
`disabled`. Nothing leaves `closed`: `user:restore` refuses it, and so does any
future reactivation path. `disabled` keeps its ADR-0158 meaning. Reusing
`disabled` with an "erased" flag was rejected because the restore command would
then revive an anonymized account.

### 2. No grace window

Closure takes effect when it is accepted. Re-authentication (current password,
plus a second factor when MFA is enabled) is the confirmation step for a
self-closure (#654). A pending-closure state would need a scheduled job, an
intermediate status, a decision on sign-in during the window, and reminder
mail, none of which any slice needs yet. A later ADR can add one.

### 3. Close, then erase, in one use case

`closeUserAccount` runs two steps:

1. In one transaction: set status `closed`, revoke every Refresh Session, Web
   Session, open Email Verification Token, and open Password Reset Token (as
   `user:disable` does), and append the closure event (decision 8).
2. Erase or anonymize each store (decision 6), reporting per store.

If step 2 fails part-way, the account stays `closed` and sign-in stays blocked.
`user:erase` is idempotent: it refuses an account that is not `closed`,
finishes the remaining stores, and reports already-erased stores as
`already absent`. No `erased_at` column is added; a half-erased account is
`status = 'closed'` with an email still present, and the result of `user:erase`
is the per-store report.

### 4. Sole owner: refuse

When the account is the only active `owner` of any Organization, both the
operator command (#650) and the self-closure route (#654) refuse, name those
Organizations, and change nothing. The person transfers ownership
(`membership.owner_transferred`) first. Suspending the Organization was
rejected: closing a personal account must not unilaterally end a tenant.

The rule holds for a suspended Organization, where ownership transfer is
refused. The runbook path is: restore the Organization, transfer ownership,
suspend it again. A self-closure receives the documented error and the person
contacts support. A `--force` override and excluding suspended Organizations
from the check were rejected: one adds an escape hatch, the other leaves an
Organization with no owner.

### 5. Audit actor: keep the opaque identifier

`organization_audit_events.actor_user_account_id` stays on every event the
person caused. The trigger and the append-only rule are unchanged. Audit
redaction empties each `target_label` that names the person — their username,
or their email on an invitation event, including invitations another member
sent (#653) — and the per-action `detail` whitelist is checked so it carries no
email or username of the closed account. Breaking the actor link was rejected:
it would require changing the trigger and ADR-0035, and it would destroy the
evidence of who did what. The retained identifier leads to no person once the
account row is anonymized.

### 6. Outcome per store

| Store                                                                                                                                                    | Outcome                                                                                 | Reason owner   |
| -------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- | -------------- |
| `user_accounts`                                                                                                                                          | Anonymized in place: placeholder username (decision 7), email and password hash removed | Identity       |
| `auth_identities`, `refresh_tokens`, `web_sessions`, `email_verification_tokens`, `password_reset_tokens`, `user_mfa_factors`, `user_mfa_recovery_codes` | Erased                                                                                  | Auth           |
| `organization_members`                                                                                                                                   | Retained, disabled; the row holds opaque identifiers only                               | Identity       |
| `organization_invitations` addressed to the account's email (open, expired, or consumed)                                                                 | Erased                                                                                  | Identity       |
| `organization_invitations` the account sent                                                                                                              | Retained; the inviter is the opaque identifier                                          | Identity       |
| `organization_audit_events`                                                                                                                              | Retained; labels redacted (decision 5); 24-month retention                              | Identity       |
| `user_account_status_audits`                                                                                                                             | Retained; append-only, opaque identifiers only                                          | Identity       |
| `api_keys.created_by`, `api_keys.last_rotated_by`                                                                                                        | Retained; shown as the placeholder username                                             | Identity       |
| `user_avatars` and the Avatar object                                                                                                                     | Erased                                                                                  | Avatar         |
| `user_avatar_audits`                                                                                                                                     | Retained; append-only, no image bytes or URL                                            | Avatar         |
| Email outbox                                                                                                                                             | Queued requests to the address cancelled and payloads erased, except decision 9         | Auth           |
| `idempotency_records` under an Account Idempotency Scope                                                                                                 | Retained until their existing expiry                                                    | Idempotency    |
| `auth_email_recipient_rate_limits`, `auth_registration_attempt_counters`                                                                                 | Retained until their 24-hour window expires; they hold HMACs, not the address           | Auth           |
| Redis authentication cache entries for the account                                                                                                       | Evicted at closure                                                                      | Auth           |
| Application, Nginx, and Loki logs                                                                                                                        | Retained until their 30-day maximum                                                     | Infrastructure |
| Postgres backups                                                                                                                                         | Retained until the lifecycle rule expires them (decision 10)                            | Infrastructure |

Membership is disabled rather than deleted because the glossary defines
removing access as disabling the relationship, and audit `target_id` values
point at membership rows. #651 is amended to require no _active_ membership.

### 7. Placeholder username

The anonymized username is `closed~` followed by 24 random base32 characters
(31 characters). `~` is outside the registration and login pattern, so nobody
can register or sign in with a placeholder, and no reserved-prefix check is
needed. The random part is not derived from the account identifier, which the
Audit Read and the roster deliberately never expose. Readers of the audit
trail, invitations, and the API-key list see `closed~…` where the username was.

### 8. The closure act is a status audit event

Closure appends `user_account.closed` to `user_account_status_audits`, the
append-only table that already records disable and restore. A self-closure
uses `actor_source = 'authenticated_user'` with the account as its own actor;
an operator closure uses `'self_declared_operator'`. The table gains a `reason`
column, a closed enum (`self_request`, `operator_erasure_request`), null for
the existing actions. Free text was rejected because a reason typed by an
operator can carry personal data into a table nobody can edit. A repeated
close appends nothing. `organization_audit_events` cannot hold the act: its
`organization_id` is `NOT NULL` and closure belongs to no Organization.

### 9. In-flight email

Erasure does not wait for an Email Delivery Request holding a live dispatch
lease. The outbox store reports `in progress` rather than `erased` or
`cancelled`, and a later `user:erase` erases the payload once the lease ends.
The guarantee is: no provider call starts after the closure transaction
commits; at most one call that passed its final credential check before that
commit may still complete. Waiting for the lease inside closure was rejected
because it ties a person-facing request to a provider timeout.

The closure confirmation email (#654) is queued before the address is erased,
is distinguishable from other mail to that address, and is exempt from
cancellation until delivery or terminal failure is recorded; its payload is
then erased.

### 10. Backups and restore

Live data is erased at closure. Copies in Postgres backups expire within
**365 days** of the closure, the age of the oldest monthly dump. Object backups
do not exist yet (#386).

A restore must not make a closed account identifiable again. Restoring the
newest hourly dump loses at most the closures of the last hour, the RPO.
Restoring an older dump requires the operator performing the restore to take
the list of `closed` accounts from the newest available dump and run
`user:erase` for each before traffic is admitted. No separate closure ledger
outside the database is kept, because every dump newer than a closure already
records it.

### 11. Closed account before erasure completes

Login returns the generic Login credential failure. Password Recovery and
verification resend return their generic response and send nothing.
Registration with the account's email or username returns
`409 AUTH_IDENTITY_UNAVAILABLE`, as for an `active` or `disabled` account
([ADR-0178](0178-registration-may-confirm-an-active-account.md)), so the
answer reveals no new state. After erasure the email and the old username can
be registered again.

### 12. Legal hand-off

This is an engineering decision, not legal advice. Until counsel answers under
[#380](https://github.com/AiHub-Ecosystem/aihub-be/issues/380), AIHUB assumes:
closure and live erasure happen when the request is accepted, backup copies
last at most 365 days, and the opaque actor identifier stays in audit for 24
months. Counsel is asked:

- which response deadline Decree 356/2025/ND-CP sets for an account deletion request;
- whether 365-day backup retention is acceptable for erased accounts, or the monthly tier must be shortened;
- whether an audit row keeping an opaque identifier of an anonymized account counts as anonymized data.

## Follow-up slices

| Slice                                                                                        | Unblocked by decisions |
| -------------------------------------------------------------------------------------------- | ---------------------- |
| [#650](https://github.com/AiHub-Ecosystem/aihub-be/issues/650) operator closes an account    | 1, 3, 4, 8, 11         |
| [#651](https://github.com/AiHub-Ecosystem/aihub-be/issues/651) erase identity data per store | 3, 6, 7, 9, 10         |
| [#652](https://github.com/AiHub-Ecosystem/aihub-be/issues/652) remove the Avatar             | 6                      |
| [#653](https://github.com/AiHub-Ecosystem/aihub-be/issues/653) anonymize the audit trail     | 5, 7, 8                |
| [#654](https://github.com/AiHub-Ecosystem/aihub-be/issues/654) self-closure                  | 2, 4, 9                |
| [#655](https://github.com/AiHub-Ecosystem/aihub-be/issues/655) export                        | 6                      |
| [#656](https://github.com/AiHub-Ecosystem/aihub-be/issues/656) database proof                | 5, 6                   |

## Consequences

- ADR-0158 gains a terminal status its restore command refuses, and its status
  audit gains an action and a nullable `reason` column.
- ADR-0035 is unchanged: label redaction is already the sanctioned
  modification, and the actor column keeps its value. ADR-0023 is unchanged:
  `usage_records.actor_id` identifies customer end users, not User Accounts.
- Past audit events, invitations, and API keys display `closed~…` for the
  closed account's username.
- A restore from anything but the newest dump has a mandatory re-erasure step.
