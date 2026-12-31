import { internalError } from '@/common/errors/app-error';
import type { EmailOutboxPort } from '@/modules/auth/email-delivery/application/ports/email-outbox.port';
import type {
  IssuePasswordResetTokenInput,
  PasswordResetResult,
  PasswordResetTarget,
  PasswordResetTokenCheckResult,
  PasswordResetTokenRepositoryPort,
} from '@/modules/auth/password-reset/application/password-reset-token-repository.port';
import { isAccountStatus } from '@/modules/auth/shared/infrastructure/auth-row';
import {
  insertEmailDelivery,
  lockIssuableIdentity,
  lockOwningAccount,
} from '@/modules/auth/shared/infrastructure/local-auth-statements';
import {
  type AuthRepositoryClient,
  authDatabaseNow,
  authQueryRows,
  authTransaction,
} from '@/modules/auth/shared/infrastructure/persistence/auth-prisma';
import { cancelVerificationSignIn } from '@/modules/auth/shared/infrastructure/user-account-status-transaction';
import { revokeUserWebSessions } from '@/modules/auth/shared/infrastructure/web-session-statements';
import { recordSecurityJournalEntry } from '@/modules/persistence/persistence.module';

/** The password-reset token and its account, as the two reads project them. */
interface PasswordResetTokenRow {
  readonly id: string;
  readonly userAccountId: string;
  readonly expiresAt: Date;
  readonly consumedAt: Date | null;
  readonly status: string;
}

type PasswordResetTokenInspection =
  | { readonly kind: 'valid'; readonly id: string; readonly userId: string }
  | {
      readonly kind: 'invalid';
      readonly reason: 'missing' | 'inactive' | 'expired' | 'consumed';
    };

function inspectPasswordResetToken(
  row: PasswordResetTokenRow | undefined,
  now: Date,
): PasswordResetTokenInspection {
  if (row === undefined) {
    return { kind: 'invalid', reason: 'missing' };
  }
  if (
    Number.isNaN(row.expiresAt.getTime()) ||
    (row.consumedAt !== null && Number.isNaN(row.consumedAt.getTime())) ||
    !isAccountStatus(row.status)
  ) {
    return { kind: 'invalid', reason: 'missing' };
  }
  if (row.status !== 'active') {
    return { kind: 'invalid', reason: 'inactive' };
  }
  if (row.consumedAt !== null) {
    return { kind: 'invalid', reason: 'consumed' };
  }
  if (row.expiresAt.getTime() <= now.getTime()) {
    return { kind: 'invalid', reason: 'expired' };
  }
  return { kind: 'valid', id: row.id, userId: row.userAccountId };
}

/** The account a reset token belongs to; the token's account never changes. */
const PASSWORD_RESET_ACCOUNT_SQL =
  'SELECT user_account_id FROM password_reset_tokens WHERE token_hash = $1';

/**
 * The reset token joined to its account, aliased to the model's field names so
 * the locking read (SQL) and the plain read (generated client) map the same way.
 * Only the token row is locked here: the account is already held by the caller.
 */
const LOCK_PASSWORD_RESET_SQL = `
  SELECT token.id,
         token.user_account_id AS "userAccountId",
         token.expires_at AS "expiresAt",
         token.consumed_at AS "consumedAt",
         account.status
  FROM password_reset_tokens token
  JOIN user_accounts account ON account.id = token.user_account_id
  WHERE token.token_hash = $1
  FOR UPDATE OF token
`;

/**
 * One Password Reset Token: issue, check, and the reset that consumes it.
 *
 * The reset changes the password, consumes every open reset token, and revokes
 * every Refresh Session and Web Session of the account as one transaction
 * (ADR-0025). All writes happen here so they share that transaction.
 */
export class PostgresPasswordResetTokenRepository
  implements PasswordResetTokenRepositoryPort
{
  constructor(
    private readonly client: AuthRepositoryClient,
    private readonly emailOutbox: EmailOutboxPort,
  ) {}

  async issuePasswordResetToken(
    input: IssuePasswordResetTokenInput,
  ): Promise<PasswordResetTarget | undefined> {
    return authTransaction(this.client, async (transaction) => {
      // Lock order: account and password identity, then reset tokens (ADR-0107).
      const row = await lockIssuableIdentity(
        transaction,
        this.emailOutbox,
        input,
        'active',
      );
      if (row === undefined) {
        return undefined;
      }

      await transaction.orm.public.PasswordResetToken.where({
        userAccountId: row.id,
        consumedAt: null,
      }).updateAndCount({ consumedAt: input.now });
      await transaction.orm.public.PasswordResetToken.create({
        id: input.tokenId,
        userAccountId: row.id,
        tokenHash: input.tokenHash,
        expiresAt: input.tokenExpiresAt,
        createdAt: input.now,
      });
      await insertEmailDelivery(
        transaction,
        this.emailOutbox,
        input.emailDelivery,
        row.id,
      );
      return { email: row.email };
    });
  }

  async checkPasswordResetToken(input: {
    readonly tokenHash: string;
    readonly now: Date;
  }): Promise<PasswordResetTokenCheckResult> {
    const token = await this.client.orm.public.PasswordResetToken.where({
      tokenHash: input.tokenHash,
    })
      .select('id', 'userAccountId', 'expiresAt', 'consumedAt')
      .include('userAccount', (account) => account.select('status'))
      .first();
    const inspection = inspectPasswordResetToken(
      token?.userAccount === null || token === null
        ? undefined
        : {
            id: token.id,
            userAccountId: token.userAccountId,
            expiresAt: token.expiresAt,
            consumedAt: token.consumedAt,
            status: token.userAccount.status,
          },
      input.now,
    );
    return inspection.kind === 'valid' ? { kind: 'valid' } : inspection;
  }

  async consumePasswordReset(input: {
    readonly tokenHash: string;
    readonly passwordHash: string;
    readonly now: Date;
  }): Promise<PasswordResetResult> {
    return authTransaction(this.client, async (transaction) => {
      // Lock order: the User Account, then its tokens (ADR-0025). The token is
      // read again under the lock, so a reset or a reset-link request that won
      // the account first is seen as a consumed token, not raced.
      if (
        !(await lockOwningAccount(transaction, PASSWORD_RESET_ACCOUNT_SQL, [
          input.tokenHash,
        ]))
      ) {
        return { kind: 'invalid', reason: 'missing' };
      }
      const rows = await authQueryRows<PasswordResetTokenRow>(
        transaction,
        LOCK_PASSWORD_RESET_SQL,
        [input.tokenHash],
        {
          id: 'pg/text@1',
          userAccountId: 'pg/text@1',
          expiresAt: 'pg/timestamptz-date@1',
          consumedAt: { codecId: 'pg/timestamptz-date@1', nullable: true },
          status: 'pg/text@1',
        },
      );
      const admittedAt = await authDatabaseNow(transaction);
      const inspection = inspectPasswordResetToken(rows[0], admittedAt);
      if (inspection.kind === 'invalid') {
        return inspection;
      }

      // The token is spent before the password changes, so a token that was
      // spent after it was read answers as consumed with nothing written.
      const consumed = await transaction.orm.public.PasswordResetToken.where({
        id: inspection.id,
        consumedAt: null,
      }).updateAndCount({ consumedAt: admittedAt });
      if (consumed === 0) {
        return { kind: 'invalid', reason: 'consumed' };
      }

      const identity = await transaction.orm.public.AuthIdentity.where({
        userAccountId: inspection.userId,
        provider: 'password',
      }).updateAndCount({
        passwordHash: input.passwordHash,
        updatedAt: admittedAt,
      });
      if (identity === 0) {
        throw internalError('local password identity is missing');
      }
      await transaction.orm.public.PasswordResetToken.where({
        userAccountId: inspection.userId,
        consumedAt: null,
      }).updateAndCount({ consumedAt: admittedAt });
      await transaction.orm.public.RefreshToken.where({
        userAccountId: inspection.userId,
        revokedAt: null,
      }).updateAndCount({ revokedAt: admittedAt });
      await revokeUserWebSessions(transaction, inspection.userId, admittedAt);
      // A reset closes every way into the account it was meant to close. An
      // open verification token is superseded, and a verified token that has
      // not signed in yet loses its one claim by recording signedInAt
      // (#437 TM-05). Only a bound token can ever sign in, so a token without
      // a binding is left as verification alone.
      await transaction.orm.public.EmailVerificationToken.where({
        userAccountId: inspection.userId,
        consumedAt: null,
      }).updateAndCount({
        consumedAt: admittedAt,
        consumedReason: 'superseded',
      });
      await cancelVerificationSignIn(
        transaction,
        inspection.userId,
        admittedAt,
      );
      await recordSecurityJournalEntry(transaction, {
        act: 'password.reset',
        userAccountId: inspection.userId,
        state: {},
      });
      return { kind: 'reset', userId: inspection.userId };
    });
  }
}
