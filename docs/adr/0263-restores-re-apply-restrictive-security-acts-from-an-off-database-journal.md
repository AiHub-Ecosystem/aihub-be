# ADR-0263: Restores re-apply restrictive security acts from an off-database journal

- Status: Accepted; the restore gate gains an evidence-recovery step from [ADR-0265](0265-a-restore-accounts-for-lost-usage-quota-sandbox-idempotency-and-billing-evidence.md) and the fence, reopen checklist and measured loss window are implemented by #2436. [ADR-0278](0278-the-security-journal-ships-from-a-host-job-and-replays-net-acts-in-order.md) amends decisions 2, 3 and 4
- Date: 2026-12-14
- Approval: The AIHUB owner confirmed the design-session recommendations
  (Q1-Q8) for #876.
- Related issue: [#876](https://github.com/AiHub-Ecosystem/aihub-be/issues/876)
- Amends: [ADR-0209](0209-user-account-closure.md) (§10: closures and erasures after the restore point are re-applied from the Security journal)
- Builds on: [ADR-0165](0165-production-availability-and-single-host-risk.md),
  [ADR-0231](0231-durable-cross-store-erasure-recovery.md),
  [ADR-0035](0035-organization-audit-trail-boundary.md)

## Context

Postgres is backed up by an hourly `pg_dump` to R2 (RPO about one hour,
ADR-0165). Hourly dumps are kept 2 days, daily dumps 30 days and monthly dumps
365 days. There is no WAL archiving; #504 owns point-in-time recovery.

A restore returns every table to its Restore point. Security decisions taken
after that point are undone with the rows that held them:

- a revoked API key is active again;
- a removed member or demoted owner has their access back;
- a suspended Organization runs again;
- retired identity trust is accepted again;
- reset passwords and redeemed recovery codes work again; and
- an erased account becomes identifiable again.

The Organization Audit Events that recorded these acts are in the same
database, so nothing says what to re-apply. Only some auth events are logged,
and Loki keeps 30 days with no backup (ADR-0190). That is shorter than the
oldest dump a restore may use.

ADR-0209 §10 re-erases closed accounts from the newest dump's list and keeps
no ledger outside the database. That list misses closures after the newest
dump. ADR-0231 already asks for a minimal erasure record outside the restored
database, "following #876".

A restore to just before a known corruption can lose an arbitrarily long
window, so shrinking the RPO with PITR does not remove the need.

## Decision

1. **A Security journal exists, independent of PITR.** #504 can shrink the
   loss window; it does not replace the journal.
2. **Storage: transactional outbox, shipped to R2.**
   - A restrictive act writes a `security_journal` row in the same transaction
     as the act.
   - An in-app scheduler behind an advisory lock ships new rows every 30 s as
     append-only, `age`-encrypted objects under their own R2 prefix. They are
     retained 400 days, longer than the oldest monthly dump.
   - An alert fires when shipping lags by more than 5 minutes. Acts in the
     last unshipped interval before a disaster can be lost; that bound is
     accepted.
3. **Only restrictive acts are journaled:**
   - API-key revocation and rotation;
   - membership removal, role demotion and ownership transfer;
   - Organization suspension;
   - every Organization identity-configuration change, through the owner
     API or `identity:set` (including `--disable`);
   - password reset, second-factor change and recovery-code consumption
     (by code id);
   - User Account closure and erasure.

   Each entry holds identifiers, the action, the moment, and the resulting
   non-secret state (role, owner id, public identity configuration and its
   version). It never holds a credential, token, hash or personal data beyond
   identifiers.

   Permissive acts are not journaled: key creation, member addition and
   promotion. Losing one fails closed, and the customer repeats it.

4. **Re-apply: one idempotent command.**
   `restore:reapply --since <restore-point>` applies the latest journaled
   state per subject before traffic reopens:
   - revoke the key;
   - disable the membership or set its role;
   - set the latest owner;
   - suspend the Organization;
   - set the identity configuration;
   - run `user:erase`;
   - mark the recovery code consumed.

   Two acts cannot be replayed without secrets, so the command restores their
   security outcome instead:
   - a password reset in the window makes the restored password unusable,
     and the user recovers through forgot-password;
   - a second-factor change in the window disables the account for
     operator-assisted recovery.

5. **Blanket reset, independent of the journal:**
   - revoke every Refresh Token and Web Session;
   - invalidate every outstanding password-reset, verification and invitation
     token;
   - keep traffic closed for at least 960 s (the 900 s User Access JWT
     lifetime plus 60 s skew) after the last issuer stopped, rather than
     rotating the signing key;
   - purge Redis identity caches with `identity:cache-purge`, after the
     surviving quota counters have been captured. Process-local caches go
     with the restarted processes.
6. **Gate:**
   - every application process (Production, Sandbox, all slots) and every
     host job, including `backup-postgres.sh`, is stopped during restore and
     recovery;
   - there is no new maintenance mode, and nginx answers 502;
   - recovery commands run as one-off containers with pollers disabled;
   - traffic reopens only after the recovery checklist passes;
   - the rehearsal records the Restore point and the measured loss window
     (#837 owns scheduled rehearsals).

## Alternatives considered

- **Loki as the record.** Rejected: 30-day retention and no backup, while a
  restore may use a 365-day-old dump.
- **Synchronous write to R2 inside the request.** Rejected: it ties R2
  latency and failure to every revocation.
- **Journal permissive acts too.** Rejected: re-applying them is not needed
  for safety, and losing them fails closed.
- **Event sourcing.** The journal is not a source of truth and is never read
  outside recovery, so ADR-0154 is not reopened.
- **Rotate the JWT signing key.** Rejected: the closed-traffic wait costs
  nothing during a restore that already takes longer.

## Consequences

- ADR-0209 §10 keeps re-erasing closed accounts from the newest dump. In
  addition, `restore:reapply` re-applies closures and erasures journaled after
  the Restore point, so "no separate closure ledger outside the database"
  becomes "the Security journal carries closures and erasures after the
  Restore point". This satisfies ADR-0231's off-database erasure record.
- The journal is personal data limited to identifiers. It belongs in the data
  inventory, and an erasure does not redact entries that are needed to re-apply
  it.
- Email outbox recovery and usage, billing, quota, Sandbox and idempotency
  loss-window evidence are separate decisions, tracked as #876 sub-issues.
