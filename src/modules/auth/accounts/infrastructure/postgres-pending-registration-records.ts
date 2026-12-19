import type { PendingRegistrationRecordPort } from '@/modules/auth/accounts/application/expire-pending-registrations';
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
// ponytail: a pending account referenced by a row this does not delete (a
// session, a membership) fails the statement on its foreign key, and the run
// reports it. Add those tables here if such an account ever turns up.
const DELETE_EXPIRED_PENDING_SQL = `
  WITH expired AS (
    SELECT account.id FROM user_accounts account
    WHERE account.status = 'pending_verification' AND account.updated_at <= $1
      AND NOT EXISTS (
        SELECT 1 FROM user_account_status_audits audit
        WHERE audit.user_account_id = account.id
      )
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

export class PostgresPendingRegistrationRecords
  implements PendingRegistrationRecordPort
{
  constructor(private readonly client: AuthRepositoryClient) {}

  async deleteExpiredPending(input: {
    readonly expiredAtOrBefore: Date;
    readonly limit: number;
  }): Promise<number> {
    const rows = await authQueryRows(this.client, DELETE_EXPIRED_PENDING_SQL, [
      input.expiredAtOrBefore,
      input.limit,
    ]);
    return rows.length;
  }
}
