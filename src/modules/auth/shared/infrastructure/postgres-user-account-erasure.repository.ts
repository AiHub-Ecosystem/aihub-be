import { internalError } from '@/common/errors/app-error';
import {
  confirmedErasure,
  erasureStatusFor,
  identityAlreadyErased,
  newErasurePlaceholder,
} from '@/modules/auth/shared/application/user-account-erasure';

import type {
  AccountErasureSubject,
  AccountInvitationErasure,
  ErasureStoreStatus,
  ErasureStores,
  UserAccountErasureStore,
} from '@/modules/auth/shared/application/user-account-erasure.port';
import {
  type AuthRepositoryClient,
  type AuthTransactionClient,
  authQueryRows,
  authTransaction,
} from './auth-prisma';

type EraseAccountEmail = (
  transaction: AuthTransactionClient,
  subject: AccountErasureSubject,
) => Promise<ErasureStoreStatus>;

// shortcut: legacy outbox matching scans under a 60-second budget, add resumable matching if backlogs outgrow it.
const ERASURE_TRANSACTION_OPTIONS = { maxWait: 1_000, timeout: 60_000 };

class UnconfirmedOutbox extends Error {
  constructor(readonly status: ErasureStoreStatus) {
    super('Email outbox erasure is incomplete');
  }
}

export class PostgresUserAccountErasureRepository
  implements UserAccountErasureStore
{
  constructor(
    private readonly client: AuthRepositoryClient & { close?(): Promise<void> },
    private readonly eraseEmail: EraseAccountEmail,
    private readonly invitations: AccountInvitationErasure<AuthTransactionClient>,
  ) {}

  async accountStatus(userAccountId: string): Promise<string | undefined> {
    const account = await this.client.userAccount.findUnique({
      where: { id: userAccountId },
      select: { status: true },
    });
    return account?.status;
  }

  async eraseCredentials(userAccountId: string): Promise<ErasureStores> {
    const where = { userAccountId };
    const credentialStores = {
      user_mfa_factors: () => this.client.userMfaFactor.deleteMany({ where }),
      user_mfa_recovery_codes: () =>
        this.client.userMfaRecoveryCode.deleteMany({ where }),
      refresh_tokens: () => this.client.refreshToken.deleteMany({ where }),
      web_sessions: () => this.client.webSession.deleteMany({ where }),
      email_verification_tokens: () =>
        this.client.emailVerificationToken.deleteMany({ where }),
      password_reset_tokens: () =>
        this.client.passwordResetToken.deleteMany({ where }),
    };
    const stores: Record<string, ErasureStoreStatus> = {};
    for (const [store, erase] of Object.entries(credentialStores)) {
      try {
        const { count } = await erase();
        stores[store] = erasureStatusFor(count);
      } catch {
        stores[store] = 'failed';
      }
    }
    return stores;
  }

  async eraseIdentity(userAccountId: string): Promise<ErasureStores> {
    const pending = {
      email_delivery_requests: 'in progress',
      organization_audit_events: 'in progress',
      organization_invitations: 'in progress',
      auth_identities: 'in progress',
      user_accounts: 'in progress',
    } satisfies Record<string, ErasureStoreStatus>;
    let stage: keyof typeof pending = 'user_accounts';
    try {
      return await authTransaction(
        this.client,
        async (transaction) => {
          const [account] = await authQueryRows<{ username: string }>(
            transaction,
            "SELECT username FROM user_accounts WHERE id = $1 AND status = 'closed' FOR UPDATE",
            [userAccountId],
          );
          if (account === undefined)
            throw internalError('Closed User Account is unavailable');
          stage = 'auth_identities';
          const identities = await transaction.authIdentity.findMany({
            where: { userAccountId },
            select: { canonicalEmail: true },
          });
          const canonicalEmails = [
            ...new Set(identities.map(({ canonicalEmail }) => canonicalEmail)),
          ].sort();
          if (identityAlreadyErased(account.username, canonicalEmails.length)) {
            return {
              email_delivery_requests: 'already absent',
              organization_audit_events: 'already absent',
              organization_invitations: 'already absent',
              auth_identities: 'already absent',
              user_accounts: 'already absent',
            } satisfies Record<keyof typeof pending, ErasureStoreStatus>;
          }
          const placeholder = newErasurePlaceholder();
          stage = 'organization_invitations';
          for (const email of canonicalEmails) {
            await this.invitations.lockInvitationRecipient(transaction, email);
          }
          stage = 'email_delivery_requests';
          const emailStatus = await this.eraseEmail(transaction, {
            id: userAccountId,
            username: account.username,
            canonicalEmails,
            placeholder,
          });
          if (!confirmedErasure(emailStatus))
            throw new UnconfirmedOutbox(emailStatus);
          stage = 'organization_audit_events';
          const auditLabels =
            await this.invitations.redactInvitationAuditLabels(
              transaction,
              canonicalEmails,
            );
          stage = 'organization_invitations';
          const invitations = await this.invitations.eraseAccountInvitations(
            transaction,
            canonicalEmails,
          );
          stage = 'auth_identities';
          const { count } = await transaction.authIdentity.deleteMany({
            where: { userAccountId },
          });
          stage = 'user_accounts';
          await transaction.userAccount.update({
            where: { id: userAccountId },
            data: { username: placeholder, updatedAt: new Date() },
          });
          return {
            email_delivery_requests: emailStatus,
            organization_audit_events: erasureStatusFor(auditLabels),
            organization_invitations: erasureStatusFor(invitations),
            auth_identities: erasureStatusFor(count),
            user_accounts: 'erased',
          } satisfies Record<keyof typeof pending, ErasureStoreStatus>;
        },
        ERASURE_TRANSACTION_OPTIONS,
      );
    } catch (error) {
      return {
        ...pending,
        [stage]: error instanceof UnconfirmedOutbox ? error.status : 'failed',
      };
    }
  }

  async close(): Promise<void> {
    await this.client.close?.();
  }
}
