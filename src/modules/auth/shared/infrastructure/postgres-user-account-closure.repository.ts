import type {
  CloseUserAccountInput,
  CloseUserAccountResult,
  ReleaseClosingAccountMemberships,
  UserAccountClosurePort,
} from '@/modules/auth/shared/application/user-account-closure.port';
import { closeDecision } from '@/modules/auth/shared/application/user-account-status.policy';
import {
  type AuthRepositoryClient,
  type AuthTransactionClient,
  authTransaction,
} from '@/modules/auth/shared/infrastructure/auth-prisma';
import {
  lockActorAndTarget,
  recordStatusAudit,
  rethrowDatabaseFailure,
  revokeAccountSessions,
} from '@/modules/auth/shared/infrastructure/user-account-status-transaction';

/** Carries a dry run's report out of the transaction it rolls back. */
class DryRunRollback extends Error {
  constructor(readonly result: CloseUserAccountResult) {
    super('dry run rolled back');
  }
}

export class PostgresUserAccountClosureRepository
  implements UserAccountClosurePort
{
  constructor(
    private readonly client: AuthRepositoryClient & {
      close?(): Promise<void>;
    },
    private readonly releaseMemberships: ReleaseClosingAccountMemberships<AuthTransactionClient>,
  ) {}

  /**
   * Account closure (ADR-0209, ADR-0210): one transaction locks the account,
   * releases its memberships unless it alone owns an Organization, sets
   * `closed`, ends every session, and appends the status audit. A dry run
   * does all of it and rolls back, so its report is the real outcome.
   */
  async closeUserAccount(
    input: CloseUserAccountInput,
  ): Promise<CloseUserAccountResult> {
    try {
      return await authTransaction(this.client, async (transaction) => {
        const locked = await lockActorAndTarget(transaction, input);
        if (locked.kind !== 'found') return locked;
        const { actorId, target } = locked;
        const decision = closeDecision({
          status: target.status,
          isActor: target.id === actorId,
        });
        if (decision === 'refuse_own_account') {
          return { kind: 'actor_is_target' };
        }
        if (decision === 'unchanged') {
          return {
            kind: 'unchanged',
            userId: target.id,
            username: target.username,
          };
        }

        const release = await this.releaseMemberships(transaction, {
          userAccountId: target.id,
          actorUserAccountId: actorId,
          actorSource: 'self_declared_operator',
          requestId: input.requestId,
          occurredAt: input.occurredAt,
        });
        if (release.kind === 'sole_owner') {
          return {
            kind: 'sole_owner',
            userId: target.id,
            username: target.username,
            organizations: release.organizations,
          };
        }

        await transaction.userAccount.update({
          where: { id: target.id },
          data: { status: 'closed', updatedAt: input.occurredAt },
        });
        const revokedSessions = await revokeAccountSessions(
          transaction,
          target.id,
          input.occurredAt,
        );
        await recordStatusAudit(transaction, {
          userAccountId: target.id,
          actorUserAccountId: actorId,
          action: 'user_account.closed',
          reason: input.reason,
          requestId: input.requestId,
          occurredAt: input.occurredAt,
        });

        const closed = {
          userId: target.id,
          username: target.username,
          revokedSessions,
          disabledMemberships: release.disabledMemberships,
        };
        if (input.dryRun) {
          throw new DryRunRollback({ kind: 'would_close', ...closed });
        }
        return { kind: 'closed', ...closed };
      });
    } catch (error) {
      if (error instanceof DryRunRollback) return error.result;
      rethrowDatabaseFailure(error);
    }
  }

  async close(): Promise<void> {
    await this.client.close?.();
  }
}
