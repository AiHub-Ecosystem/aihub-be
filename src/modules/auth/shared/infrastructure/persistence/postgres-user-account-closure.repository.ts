import type {
  CloseOwnAccountSession,
  CloseOwnAccountTransactionInput,
  CloseOwnAccountTransactionResult,
} from '@/modules/auth/accounts/application/close-own-account.port';
import type { EmailOutboxPort } from '@/modules/auth/email-delivery/application/ports/email-outbox.port';
import type { LocalAccountStatus } from '@/modules/auth/local-credentials/public/local-auth';
import type {
  CloseUserAccountInput,
  CloseUserAccountResult,
  ReleaseClosingAccountMemberships,
  ReleaseClosingAccountMembershipsInput,
  UserAccountClosurePort,
  UserAccountClosureReason,
} from '@/modules/auth/shared/application/user-account-closure.port';
import { closeDecision } from '@/modules/auth/shared/application/user-account-status.policy';
import { authorizeMfaSession } from '@/modules/auth/shared/infrastructure/auth-mfa-session.guard';
import { insertEmailDelivery } from '@/modules/auth/shared/infrastructure/local-auth-statements';
import {
  type AuthRepositoryClient,
  type AuthTransactionClient,
  authTransaction,
} from '@/modules/auth/shared/infrastructure/persistence/auth-prisma';
import {
  lockActorAndTarget,
  recordStatusAudit,
  rethrowDatabaseFailure,
  revokeAccountSessions,
} from '@/modules/auth/shared/infrastructure/user-account-status-transaction';
import {
  queryRawRows,
  recordSecurityJournalEntry,
} from '@/modules/persistence/persistence.module';

/** Carries a dry run's report out of the transaction it rolls back. */
class DryRunRollback extends Error {
  constructor(readonly result: CloseUserAccountResult) {
    super('dry run rolled back');
  }
}

class SelfClosureRollback extends Error {
  constructor(readonly result: CloseOwnAccountTransactionResult) {
    super('self-closure refused');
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

        const closed = await this.closeLockedAccount(
          transaction,
          {
            userAccountId: target.id,
            actorUserAccountId: actorId,
            actorSource: 'self_declared_operator',
            requestId: input.requestId,
            occurredAt: input.occurredAt,
            fromStatus: target.status,
          },
          input.reason,
        );
        if (closed.kind === 'sole_owner') {
          return {
            kind: 'sole_owner',
            userId: target.id,
            username: target.username,
            organizations: closed.organizations,
          };
        }

        const details = {
          userId: target.id,
          username: target.username,
          revokedSessions: closed.revokedSessions,
          disabledMemberships: closed.disabledMemberships,
        };
        if (input.dryRun) {
          throw new DryRunRollback({ kind: 'would_close', ...details });
        }
        return { kind: 'closed', ...details };
      });
    } catch (error) {
      if (error instanceof DryRunRollback) return error.result;
      rethrowDatabaseFailure(error);
    }
  }

  async hasLiveSession(
    input: CloseOwnAccountSession,
    now: Date,
  ): Promise<boolean> {
    try {
      const session = await this.client.orm.public.WebSession.where(
        (f, { fns }) =>
          fns.and(
            f.id.eq(input.sessionId),
            f.userAccountId.eq(input.userId),
            f.proofKeyJkt.eq(input.proofKeyJkt),
            f.revokedAt.eq(null),
            f.expiresAt.gt(now),
          ),
      )
        .select('id')
        .first();
      return session !== null;
    } catch (error) {
      rethrowDatabaseFailure(error);
    }
  }

  async closeOwnAccount(
    input: CloseOwnAccountTransactionInput,
    emailOutbox: EmailOutboxPort,
  ): Promise<CloseOwnAccountTransactionResult> {
    try {
      return await authTransaction(this.client, async (transaction) => {
        // ADR-0107 takes the User Account lock before credential or session rows.
        const [account] = await queryRawRows<{ status: string }>(
          transaction,
          'SELECT status FROM user_accounts WHERE id = $1 FOR UPDATE',
          [input.userId],
          { status: 'pg/text@1' },
        );
        if (account?.status !== 'active') return { kind: 'invalid_session' };

        const [identity] = await queryRawRows<{ email: string }>(
          transaction,
          "\n          SELECT canonical_email AS email\n          FROM auth_identities\n          WHERE user_account_id = $1\n            AND provider = 'password'\n            AND password_hash = $2\n          FOR UPDATE\n        ",
          [input.userId, input.passwordHash],
          { email: 'pg/text@1' },
        );
        if (identity === undefined) return { kind: 'invalid_proof' };
        const proof = await authorizeMfaSession(
          transaction,
          input.userId,
          input.mfaProof,
          input.now(),
        );
        if (proof === undefined) return { kind: 'invalid_proof' };

        const [session] = await queryRawRows<{ expiresAt: Date }>(
          transaction,
          '\n          SELECT expires_at AS "expiresAt"\n          FROM web_sessions\n          WHERE id = $1\n            AND user_account_id = $2\n            AND proof_key_jkt = $3\n            AND revoked_at IS NULL\n          FOR UPDATE\n        ',
          [input.sessionId, input.userId, input.proofKeyJkt],
          { expiresAt: 'pg/timestamptz-date@1' },
        );
        const occurredAt = input.now();
        if (session === undefined || session.expiresAt <= occurredAt) {
          throw new SelfClosureRollback({ kind: 'invalid_session' });
        }
        const result = await this.closeLockedAccount(
          transaction,
          {
            userAccountId: input.userId,
            actorUserAccountId: input.userId,
            actorSource: 'authenticated_user',
            requestId: input.requestId,
            occurredAt,
            fromStatus: 'active',
          },
          'subject_request',
        );
        if (result.kind === 'sole_owner') throw new SelfClosureRollback(result);

        await insertEmailDelivery(
          transaction,
          emailOutbox,
          {
            kind: 'account_closure_confirmation_email',
            payload: { email: identity.email },
            createdAt: occurredAt,
          },
          input.userId,
        );
        if (session.expiresAt <= input.now()) {
          throw new SelfClosureRollback({ kind: 'invalid_session' });
        }
        return { kind: 'closed' };
      });
    } catch (error) {
      if (error instanceof SelfClosureRollback) return error.result;
      rethrowDatabaseFailure(error);
    }
  }

  private async closeLockedAccount(
    transaction: AuthTransactionClient,
    input: ReleaseClosingAccountMembershipsInput & {
      readonly fromStatus: LocalAccountStatus;
    },
    reason: UserAccountClosureReason,
  ) {
    const { fromStatus, ...membershipRelease } = input;
    const release = await this.releaseMemberships(
      transaction,
      membershipRelease,
    );
    if (release.kind === 'sole_owner') return release;
    await transaction.orm.public.UserAccount.where({
      id: input.userAccountId,
    }).updateFirst({ status: 'closed', updatedAt: input.occurredAt });
    const revokedSessions = await revokeAccountSessions(
      transaction,
      input.userAccountId,
      input.occurredAt,
    );
    await recordStatusAudit(transaction, {
      ...membershipRelease,
      reason,
      action: 'user_account.closed',
      fromStatus,
      toStatus: 'closed',
    });
    await recordSecurityJournalEntry(transaction, {
      act: 'user.closed',
      userAccountId: input.userAccountId,
      state: { reason },
    });
    return {
      kind: 'closed',
      revokedSessions,
      disabledMemberships: release.disabledMemberships,
    } as const;
  }

  async close(): Promise<void> {
    await this.client.close();
  }
}
