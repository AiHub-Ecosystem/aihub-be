import type { PendingRegistrationRecordPort } from '@/modules/auth/accounts/application/expire-pending-registrations';
import type { MembershipRetentionPredicate } from '@/modules/auth/accounts/application/pending-registration-membership.port';
import {
  type AuthRepositoryClient,
  authQueryRows,
} from '@/modules/auth/shared/infrastructure/persistence/auth-prisma';

// One statement, so an account and its identity and tokens go together or not
// at all. `SKIP LOCKED` leaves an account a registration or a verification
// holds: it is then no longer expired, or it is the other transaction's to end.
// An account with a status audit is skipped too: it went through an operator
// act (a disable, or a recovery that reopened verification), so it is not an
// abandoned registration, and its append-only audit would refuse the delete
// and fail the whole batch (ADR-0272).
// An account a row outside this statement still references through an
// foreign key that this statement does not delete is skipped: the reference
// keeps the account, so deleting it would fail the statement on the foreign
// key and roll back the whole batch, and the oldest such account would then
// be selected again on every run, starving the rest (ADR-0123, ADR-0045). A
// pending account cannot sign in, so it can hold two such references: the
// Organization Membership a first-owner attachment (ADR-0045) created, and the
// append-only Legal Acceptance its registration recorded (ADR-0285). Either
// one retains the account; it is not expired.
// Both statements share the predicate template below so the delete and the
// retained count cannot drift apart (#1041).
// shortcut: the retention exclusions name the Membership and Legal Acceptance
// references only; if a migration adds another RESTRICT reference a pending
// account can hold, extend the predicate.
export class PostgresPendingRegistrationRecords
  implements PendingRegistrationRecordPort
{
  constructor(
    private readonly client: AuthRepositoryClient,
    private readonly membershipRetention: MembershipRetentionPredicate,
  ) {}

  async deleteExpiredPending(input: {
    readonly expiredAtOrBefore: Date;
    readonly limit: number;
  }): Promise<number> {
    const sql = `
  WITH expired AS (
    SELECT account.id FROM user_accounts account
    WHERE${this.predicate(false)}
    ORDER BY account.updated_at, account.id
    LIMIT $2
    FOR UPDATE OF account SKIP LOCKED
  ), removed_tokens AS (
    DELETE FROM email_verification_tokens
    WHERE user_account_id IN (SELECT id FROM expired)
  ), removed_identities AS (
    DELETE FROM auth_identities
    WHERE user_account_id IN (SELECT id FROM expired)
  )
  DELETE FROM user_accounts
  WHERE id IN (SELECT id FROM expired)
  RETURNING id
`;
    const rows = await authQueryRows(
      this.client,
      sql,
      [input.expiredAtOrBefore, input.limit],
      { id: 'pg/text@1' },
    );
    return rows.length;
  }

  // The count of expired pending accounts a Membership or a Legal Acceptance
  // retains, each account once, for the run's bounded, non-PII signal. The
  // delete above excludes them, so this is the only place their retention is
  // reported (#1041).
  async countRetainedPending(input: {
    readonly expiredAtOrBefore: Date;
  }): Promise<number> {
    const sql = `
  SELECT count(*)::int AS retained FROM user_accounts account
  WHERE${this.predicate(true)}
`;
    const rows = await authQueryRows<{ retained: number }>(
      this.client,
      sql,
      [input.expiredAtOrBefore],
      { retained: 'pg/int4@1' },
    );
    return rows[0]?.retained ?? 0;
  }

  private predicate(retained: boolean): string {
    return `
    account.status = 'pending_verification' AND account.updated_at <= $1
      AND NOT EXISTS (
        SELECT 1 FROM user_account_status_audits audit
        WHERE audit.user_account_id = account.id
      )
      AND ${retained ? '' : 'NOT '}(
        ${this.membershipRetention('account')}
        OR EXISTS (
          SELECT 1 FROM legal_acceptances acceptance
          WHERE acceptance.user_account_id = account.id
        )
      )`;
  }
}
