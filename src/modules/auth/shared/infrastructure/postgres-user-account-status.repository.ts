import {
  disableDecision,
  restoreDecision,
} from '@/modules/auth/shared/application/user-account-status.policy';
import type {
  DisableUserAccountInput,
  DisableUserAccountResult,
  RestoreUserAccountInput,
  RestoreUserAccountResult,
  RevokeAllRefreshSessionsInput,
  RevokeAllRefreshSessionsResult,
  UserAccountStatusPort,
} from '@/modules/auth/shared/application/user-account-status.port';
import {
  type AuthRepositoryClient,
  authQueryRows,
  authTransaction,
} from '@/modules/auth/shared/infrastructure/auth-prisma';
import {
  cancelVerificationSignIn,
  findActiveActorId,
  lockActorAndTarget,
  recordStatusAudit,
  rethrowDatabaseFailure,
  revokeAccountSessions,
} from '@/modules/auth/shared/infrastructure/user-account-status-transaction';

/**
 * The longest the command waits for refresh_tokens writers. It must end inside
 * the transaction's own 5 s timeout so the wait fails as a lock timeout, and
 * while it waits every Refresh Session write queues behind it (ADR-0217).
 */
const LIMIT_LOCK_WAIT_SQL = "SET LOCAL lock_timeout = '2s'";
const LOCK_REFRESH_TOKENS_SQL = 'LOCK TABLE refresh_tokens IN EXCLUSIVE MODE';

export class PostgresUserAccountStatusRepository
  implements UserAccountStatusPort
{
  constructor(
    private readonly client: AuthRepositoryClient & {
      close?(): Promise<void>;
    },
  ) {}

  async disableUserAccount(
    input: DisableUserAccountInput,
  ): Promise<DisableUserAccountResult> {
    try {
      return await authTransaction(this.client, async (transaction) => {
        const locked = await lockActorAndTarget(transaction, input);
        if (locked.kind !== 'found') return locked;
        const { actorId, target } = locked;

        const decision = disableDecision(target.status);
        if (decision !== 'apply') {
          return {
            kind: decision === 'refuse' ? 'account_closed' : 'unchanged',
            userId: target.id,
            username: target.username,
          };
        }

        await transaction.userAccount.update({
          where: { id: target.id },
          data: { status: 'disabled', updatedAt: input.occurredAt },
        });

        const revokedSessions = await revokeAccountSessions(
          transaction,
          target.id,
          input.occurredAt,
        );

        await recordStatusAudit(transaction, {
          userAccountId: target.id,
          actorUserAccountId: actorId,
          action: 'user_account.disabled',
          requestId: input.requestId,
          occurredAt: input.occurredAt,
        });

        return {
          kind: 'disabled',
          userId: target.id,
          username: target.username,
          revokedSessions,
        };
      });
    } catch (error) {
      rethrowDatabaseFailure(error);
    }
  }

  async restoreUserAccount(
    input: RestoreUserAccountInput,
  ): Promise<RestoreUserAccountResult> {
    try {
      return await authTransaction(this.client, async (transaction) => {
        const locked = await lockActorAndTarget(transaction, input);
        if (locked.kind !== 'found') return locked;
        const { actorId, target } = locked;

        const { status } = target;
        const decision = restoreDecision(status);
        if (decision === 'unchanged') {
          return {
            kind: 'unchanged',
            userId: target.id,
            username: target.username,
          };
        }
        if (decision === 'refuse') {
          return {
            kind: 'not_disabled',
            userId: target.id,
            username: target.username,
            status,
          };
        }

        await transaction.userAccount.update({
          where: { id: target.id },
          data: { status: 'active', updatedAt: input.occurredAt },
        });

        const verificationSignIns = await cancelVerificationSignIn(
          transaction,
          target.id,
          input.occurredAt,
        );

        await recordStatusAudit(transaction, {
          userAccountId: target.id,
          actorUserAccountId: actorId,
          action: 'user_account.restored',
          requestId: input.requestId,
          occurredAt: input.occurredAt,
        });

        return {
          kind: 'restored',
          userId: target.id,
          username: target.username,
          verificationSignIns,
        };
      });
    } catch (error) {
      rethrowDatabaseFailure(error);
    }
  }

  async revokeAllRefreshSessions(
    input: RevokeAllRefreshSessionsInput,
  ): Promise<RevokeAllRefreshSessionsResult> {
    try {
      return await authTransaction(this.client, async (transaction) => {
        const actorId = await findActiveActorId(
          transaction,
          input.actorUsername,
        );
        if (actorId === undefined) {
          return { kind: 'actor_invalid' };
        }

        // Waits for every open writer of refresh_tokens and holds off new ones
        // until commit, so the UPDATE's snapshot holds each successor a
        // rotation committed while this waited (ADR-0217). EXCLUSIVE, not
        // SHARE ROW EXCLUSIVE: that mode admits a rotation's FOR UPDATE and
        // deadlocks against it.
        await authQueryRows(transaction, LIMIT_LOCK_WAIT_SQL, []);
        await authQueryRows(transaction, LOCK_REFRESH_TOKENS_SQL, []);
        const refreshResult = await transaction.refreshToken.updateMany({
          where: { revokedAt: null },
          data: { revokedAt: input.occurredAt },
        });

        await recordStatusAudit(transaction, {
          userAccountId: null,
          actorUserAccountId: actorId,
          action: 'refresh_session.revoked_all',
          requestId: input.requestId,
          occurredAt: input.occurredAt,
        });

        return {
          kind: 'revoked',
          revokedCount: refreshResult.count,
        };
      });
    } catch (error) {
      rethrowDatabaseFailure(error);
    }
  }

  async close(): Promise<void> {
    await this.client.close?.();
  }
}
