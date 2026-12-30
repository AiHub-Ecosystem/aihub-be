import type { EmailOutboxPort } from '@/modules/auth/email-delivery/application/ports/email-outbox.port';
import type { PasswordChangeRepositoryPort } from '@/modules/auth/local-credentials/application/password-change/password-change-repository.port';
import { insertEmailDelivery } from '@/modules/auth/shared/infrastructure/local-auth-statements';
import {
  type AuthRepositoryClient,
  authQueryRows,
  authTransaction,
} from '@/modules/auth/shared/infrastructure/persistence/auth-prisma';
import { cancelVerificationSignIn } from '@/modules/auth/shared/infrastructure/user-account-status-transaction';
import { revokeUserWebSessions } from '@/modules/auth/shared/infrastructure/web-session-statements';
import { recordSecurityJournalEntry } from '@/modules/persistence/persistence.module';

interface PasswordIdentityRow {
  readonly passwordHash: string;
}

interface AccountRow {
  readonly status: string;
}

const LOCK_ACCOUNT_SQL =
  'SELECT status FROM user_accounts WHERE id = $1 FOR UPDATE';
const LOCK_PASSWORD_IDENTITY_SQL = `
  SELECT password_hash AS "passwordHash"
  FROM auth_identities
  WHERE user_account_id = $1 AND provider = 'password'
  FOR UPDATE
`;

export class PostgresPasswordChangeRepository
  implements PasswordChangeRepositoryPort
{
  constructor(
    private readonly client: AuthRepositoryClient,
    private readonly emailOutbox: EmailOutboxPort,
  ) {}

  async changePassword(
    input: Parameters<PasswordChangeRepositoryPort['changePassword']>[0],
  ): Promise<boolean> {
    return authTransaction(this.client, async (transaction) => {
      const accountRows = await authQueryRows<AccountRow>(
        transaction,
        LOCK_ACCOUNT_SQL,
        [input.userId],
        { status: 'pg/text@1' },
      );
      if (accountRows[0]?.status !== 'active') return false;

      const identities = await authQueryRows<PasswordIdentityRow>(
        transaction,
        LOCK_PASSWORD_IDENTITY_SQL,
        [input.userId],
        { passwordHash: 'pg/text@1' },
      );
      const identity = identities[0];
      if (
        identity === undefined ||
        identity.passwordHash !== input.expectedPasswordHash
      ) {
        return false;
      }

      const updated = await transaction.orm.public.AuthIdentity.where({
        userAccountId: input.userId,
        provider: 'password',
        passwordHash: input.expectedPasswordHash,
      }).updateAndCount({
        passwordHash: input.passwordHash,
        updatedAt: input.now,
      });
      if (updated === 0) return false;
      await transaction.orm.public.PasswordResetToken.where({
        userAccountId: input.userId,
        consumedAt: null,
      }).updateAndCount({ consumedAt: input.now });
      await transaction.orm.public.RefreshToken.where({
        userAccountId: input.userId,
        revokedAt: null,
      })
        .with((query) =>
          input.session.kind === 'refresh'
            ? query.where((f) => f.familyId.neq(input.session.id))
            : query,
        )
        .updateAndCount({ revokedAt: input.now });
      await revokeUserWebSessions(
        transaction,
        input.userId,
        input.now,
        input.session.kind === 'web' ? input.session.id : undefined,
      );
      await cancelVerificationSignIn(transaction, input.userId, input.now);
      await insertEmailDelivery(
        transaction,
        this.emailOutbox,
        input.emailDelivery,
        input.userId,
      );
      await recordSecurityJournalEntry(transaction, {
        act: 'password.changed',
        userAccountId: input.userId,
        state: {},
      });
      return true;
    });
  }
}
