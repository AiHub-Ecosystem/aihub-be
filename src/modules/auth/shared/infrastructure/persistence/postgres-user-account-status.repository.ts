import type { EmailOutboxPort } from '@/modules/auth/email-delivery/application/ports/email-outbox.port';
import { createEmailDeliveryTransaction } from '@/modules/auth/public/email-outbox';
import {
  disableDecision,
  reopenVerificationDecision,
  restoreDecision,
} from '@/modules/auth/shared/application/user-account-status.policy';
import type {
  DisableUserAccountInput,
  DisableUserAccountResult,
  InvalidateAllOneTimeTokensInput,
  InvalidateAllOneTimeTokensResult,
  ReopenVerificationInput,
  ReopenVerificationResult,
  RestoreUserAccountInput,
  RestoreUserAccountResult,
  RevokeAllRefreshSessionsInput,
  RevokeAllRefreshSessionsResult,
  UnprovenActiveAccountsResult,
  UserAccountStatusPort,
} from '@/modules/auth/shared/application/user-account-status.port';
import { insertEmailDelivery } from '@/modules/auth/shared/infrastructure/local-auth-statements';
import {
  type AuthRepositoryClient,
  authQueryRows,
  authTransaction,
} from '@/modules/auth/shared/infrastructure/persistence/auth-prisma';
import {
  cancelVerificationSignIn,
  findActiveActorId,
  recordStatusAudit,
  rethrowDatabaseFailure,
  revokeAccountSessions,
  withLockedActorAndTarget,
} from '@/modules/auth/shared/infrastructure/user-account-status-transaction';
import { recordSecurityJournalEntry } from '@/modules/persistence/persistence.module';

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
    return withLockedActorAndTarget(
      this.client,
      input,
      async (transaction, { actorId, target }) => {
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
          fromStatus: target.status,
          toStatus: 'disabled',
          requestId: input.requestId,
          occurredAt: input.occurredAt,
        });
        await recordSecurityJournalEntry(transaction, {
          act: 'user.disabled',
          userAccountId: target.id,
          state: {},
        });

        return {
          kind: 'disabled',
          userId: target.id,
          username: target.username,
          revokedSessions,
        };
      },
    );
  }

  async restoreUserAccount(
    input: RestoreUserAccountInput,
  ): Promise<RestoreUserAccountResult> {
    return withLockedActorAndTarget(
      this.client,
      input,
      async (transaction, { actorId, target }) => {
        const { status } = target;
        const decision = restoreDecision(status, target.emailVerifiedAt);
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
        if (decision === 'unverified') {
          return {
            kind: 'unverified',
            userId: target.id,
            username: target.username,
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
          fromStatus: status,
          toStatus: 'active',
          requestId: input.requestId,
          occurredAt: input.occurredAt,
        });
        await recordSecurityJournalEntry(transaction, {
          act: 'user.restored',
          userAccountId: target.id,
          state: {},
        });

        return {
          kind: 'restored',
          userId: target.id,
          username: target.username,
          verificationSignIns,
        };
      },
    );
  }

  /**
   * ADR-0272 recovery: a disabled account with no Email Verification Proof is
   * reopened to pending verification and given one fresh Verification Token,
   * whose email is queued in the same transaction, so the ordinary verify flow
   * can prove the email. Nothing here marks the account verified; only
   * consuming that token does.
   */
  async reopenVerification(
    input: ReopenVerificationInput,
    emailOutbox: EmailOutboxPort,
  ): Promise<ReopenVerificationResult> {
    return withLockedActorAndTarget(
      this.client,
      input,
      async (transaction, { actorId, target }) => {
        const decision = reopenVerificationDecision(
          target.status,
          target.emailVerifiedAt,
        );
        if (decision === 'refuse') {
          return target.status !== 'disabled'
            ? {
                kind: 'not_disabled',
                userId: target.id,
                username: target.username,
                status: target.status,
              }
            : {
                kind: 'already_verified',
                userId: target.id,
                username: target.username,
              };
        }

        // The address is read under the same lock the transition uses. No
        // identity means there is nobody to mail, so the account keeps its
        // state and the operator learns why.
        const identity = await transaction.authIdentity.findFirst({
          where: { userAccountId: target.id, provider: 'password' },
          select: { canonicalEmail: true },
        });
        if (identity === null) {
          return {
            kind: 'identity_missing',
            userId: target.id,
            username: target.username,
          };
        }
        // The same prologue every other verification email runs: recipient
        // budget first, and a refused reservation changes nothing.
        const { token } = input;
        const reserved = await emailOutbox.reserveAuthenticationEmailRecipient(
          createEmailDeliveryTransaction(transaction),
          { email: identity.canonicalEmail, now: input.occurredAt },
        );
        if (!reserved) {
          return {
            kind: 'email_suppressed',
            userId: target.id,
            username: target.username,
          };
        }

        await transaction.userAccount.update({
          where: { id: target.id },
          data: { status: 'pending_verification', updatedAt: input.occurredAt },
        });
        await transaction.emailVerificationToken.updateMany({
          where: { userAccountId: target.id, consumedAt: null },
          data: { consumedAt: input.occurredAt, consumedReason: 'superseded' },
        });
        await transaction.emailVerificationToken.create({
          data: {
            id: token.id,
            userAccountId: target.id,
            tokenHash: token.hash,
            expiresAt: token.expiresAt,
            createdAt: input.occurredAt,
            browserBindingHash: null,
            requiresPassword: input.requiresPassword,
          },
        });
        await insertEmailDelivery(
          transaction,
          emailOutbox,
          {
            kind: 'verification_email',
            payload: {
              email: identity.canonicalEmail,
              token: token.raw,
              expiresAt: token.expiresAt.toISOString(),
            },
            createdAt: input.occurredAt,
            credentialId: token.id,
          },
          target.id,
        );
        await recordStatusAudit(transaction, {
          userAccountId: target.id,
          actorUserAccountId: actorId,
          action: 'user_account.verification_reopened',
          fromStatus: target.status,
          toStatus: 'pending_verification',
          requestId: input.requestId,
          occurredAt: input.occurredAt,
        });
        await recordSecurityJournalEntry(transaction, {
          act: 'user.verification_reopened',
          userAccountId: target.id,
          state: {},
        });

        return {
          kind: 'reopened',
          userId: target.id,
          username: target.username,
        };
      },
    );
  }

  /**
   * Read-only report of the legacy hole: accounts an old restore left active
   * without ever proving their email (ADR-0272). Bounded and ordered so the
   * operator sees one deterministic page; it writes nothing.
   */
  async listUnprovenActiveAccounts(input: {
    readonly actorUsername: string;
    readonly limit: number;
  }): Promise<UnprovenActiveAccountsResult> {
    try {
      return await authTransaction(this.client, async (transaction) => {
        const actorId = await findActiveActorId(
          transaction,
          input.actorUsername,
        );
        if (actorId === undefined) return { kind: 'actor_invalid' };

        const rows = await authQueryRows<{ id: string; username: string }>(
          transaction,
          `SELECT id, username
           FROM user_accounts
           WHERE status = 'active' AND email_verified_at IS NULL
           ORDER BY id
           LIMIT $1`,
          [input.limit],
        );
        return {
          kind: 'listed',
          accounts: rows.map((row) => ({
            userId: row.id,
            username: row.username,
          })),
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
        // ADR-0263 decision 5: the blanket post-restore reset ends Web
        // Sessions too, so the extended command revokes both session kinds.
        const webSessionResult = await transaction.webSession.updateMany({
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
          webSessionCount: webSessionResult.count,
        };
      });
    } catch (error) {
      rethrowDatabaseFailure(error);
    }
  }

  /**
   * ADR-0263 decision 5 blanket reset: every token still open in the restored
   * database may have been consumed in the lost window, so consume them all.
   * Invitations live in the Identity-owned table; this operator act is the
   * one cross-module write, mirroring the single-invitation revoke's
   * `consumedAt` close.
   */
  async invalidateAllOneTimeTokens(
    input: InvalidateAllOneTimeTokensInput,
  ): Promise<InvalidateAllOneTimeTokensResult> {
    try {
      return await authTransaction(this.client, async (transaction) => {
        const actorId = await findActiveActorId(
          transaction,
          input.actorUsername,
        );
        if (actorId === undefined) {
          return { kind: 'actor_invalid' };
        }

        const passwordResetResult =
          await transaction.passwordResetToken.updateMany({
            where: { consumedAt: null },
            data: { consumedAt: input.occurredAt },
          });
        const verificationResult =
          await transaction.emailVerificationToken.updateMany({
            where: { consumedAt: null },
            data: {
              consumedAt: input.occurredAt,
              consumedReason: 'superseded',
            },
          });
        const invitationResult =
          await transaction.organizationInvitation.updateMany({
            where: { consumedAt: null },
            data: { consumedAt: input.occurredAt },
          });

        await recordStatusAudit(transaction, {
          userAccountId: null,
          actorUserAccountId: actorId,
          action: 'one_time_token.invalidated_all',
          requestId: input.requestId,
          occurredAt: input.occurredAt,
        });

        return {
          kind: 'invalidated',
          passwordResetTokens: passwordResetResult.count,
          verificationTokens: verificationResult.count,
          invitations: invitationResult.count,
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
