import { internalError } from '@/common/errors/app-error';
import {
  confirmedErasure,
  erasureStatusFor,
  identityAlreadyErased,
  newErasurePlaceholder,
} from '@/modules/auth/shared/application/user-account-erasure';
import { ulid } from 'ulid';

import type {
  AccountErasureSubject,
  AccountOrganizationErasure,
  CredentialErasureStores,
  ErasureStoreStatus,
  IdentityErasureStores,
  UserAccountErasureStore,
  UserAccountErasureStores,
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

const ERASURE_STEP_NAMES = [
  'avatar',
  'user_mfa_factors',
  'user_mfa_recovery_codes',
  'refresh_tokens',
  'web_sessions',
  'email_verification_tokens',
  'password_reset_tokens',
  'email_delivery_requests',
  'organization_audit_labels',
  'organization_invitations',
  'auth_identities',
  'user_accounts',
] as const;

// shortcut: legacy outbox matching scans under a 60-second budget, add resumable matching if backlogs outgrow it.
const ERASURE_TRANSACTION_OPTIONS = { maxWait: 1_000, timeout: 60_000 };

class UnconfirmedOutbox extends Error {
  constructor(readonly status: ErasureStoreStatus) {
    super('Email outbox erasure is incomplete');
  }
}

async function eraseCredentialStore(
  erase: () => Promise<{ count: number }>,
): Promise<ErasureStoreStatus> {
  try {
    const { count } = await erase();
    return erasureStatusFor(count);
  } catch {
    return 'failed';
  }
}

export class PostgresUserAccountErasureRepository
  implements UserAccountErasureStore
{
  constructor(
    private readonly client: AuthRepositoryClient & { close?(): Promise<void> },
    private readonly eraseEmail: EraseAccountEmail,
    private readonly organizations: AccountOrganizationErasure<AuthTransactionClient>,
  ) {}

  async accountStatus(userAccountId: string): Promise<string | undefined> {
    const account = await this.client.userAccount.findUnique({
      where: { id: userAccountId },
      select: { status: true },
    });
    return account?.status;
  }

  async beginWorkflow(userAccountId: string): Promise<void> {
    await authTransaction(this.client, async (transaction) => {
      const operationId = `uae_${ulid()}`;
      await authQueryRows(
        transaction,
        `INSERT INTO user_account_erasure_workflows
          (operation_id, user_account_id, status)
         VALUES ($1, $2, 'in_progress')
         ON CONFLICT (user_account_id) DO UPDATE SET
           status = CASE
             WHEN user_account_erasure_workflows.status = 'completed'
               THEN 'in_progress'
             ELSE user_account_erasure_workflows.status
           END,
           updated_at = now()`,
        [operationId, userAccountId],
      );
      const [workflow] = await authQueryRows<{ operation_id: string }>(
        transaction,
        'SELECT operation_id FROM user_account_erasure_workflows WHERE user_account_id = $1 FOR UPDATE',
        [userAccountId],
      );
      if (workflow === undefined)
        throw internalError('Account erasure workflow is unavailable');
      await authQueryRows(
        transaction,
        `INSERT INTO user_account_erasure_steps (operation_id, step_name)
         SELECT $1, step_name
         FROM unnest($2::text[]) AS step_name
         ON CONFLICT (operation_id, step_name) DO NOTHING`,
        [workflow.operation_id, ERASURE_STEP_NAMES],
      );
    });
  }

  async eraseCredentials(
    userAccountId: string,
  ): Promise<CredentialErasureStores> {
    const where = { userAccountId };
    return {
      user_mfa_factors: await eraseCredentialStore(() =>
        this.client.userMfaFactor.deleteMany({ where }),
      ),
      user_mfa_recovery_codes: await eraseCredentialStore(() =>
        this.client.userMfaRecoveryCode.deleteMany({ where }),
      ),
      refresh_tokens: await eraseCredentialStore(() =>
        this.client.refreshToken.deleteMany({ where }),
      ),
      web_sessions: await eraseCredentialStore(() =>
        this.client.webSession.deleteMany({ where }),
      ),
      email_verification_tokens: await eraseCredentialStore(() =>
        this.client.emailVerificationToken.deleteMany({ where }),
      ),
      password_reset_tokens: await eraseCredentialStore(() =>
        this.client.passwordResetToken.deleteMany({ where }),
      ),
    };
  }

  async eraseIdentity(userAccountId: string): Promise<IdentityErasureStores> {
    const pending = {
      email_delivery_requests: 'in progress',
      organization_audit_labels: 'in progress',
      organization_invitations: 'in progress',
      auth_identities: 'in progress',
      user_accounts: 'in progress',
    } satisfies IdentityErasureStores;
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
            stage = 'organization_audit_labels';
            const auditRows = await this.organizations.redactAccountAudit(
              transaction,
              canonicalEmails,
              userAccountId,
            );
            return {
              email_delivery_requests: 'already absent',
              organization_audit_labels: erasureStatusFor(auditRows),
              organization_invitations: 'already absent',
              auth_identities: 'already absent',
              user_accounts: 'already absent',
            } satisfies Record<keyof typeof pending, ErasureStoreStatus>;
          }
          const placeholder = newErasurePlaceholder();
          stage = 'organization_invitations';
          for (const email of canonicalEmails) {
            await this.organizations.lockInvitationRecipient(
              transaction,
              email,
            );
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
          stage = 'organization_audit_labels';
          const auditRows = await this.organizations.redactAccountAudit(
            transaction,
            canonicalEmails,
            userAccountId,
          );
          stage = 'organization_invitations';
          const invitations = await this.organizations.eraseAccountInvitations(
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
            organization_audit_labels: erasureStatusFor(auditRows),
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

  async recordWorkflow(
    userAccountId: string,
    stores: UserAccountErasureStores,
  ): Promise<void> {
    await authTransaction(this.client, async (transaction) => {
      const existing = await authQueryRows<{ operation_id: string }>(
        transaction,
        'SELECT operation_id FROM user_account_erasure_workflows WHERE user_account_id = $1 FOR UPDATE',
        [userAccountId],
      );
      const candidateOperationId = existing[0]?.operation_id ?? `uae_${ulid()}`;
      await authQueryRows(
        transaction,
        `INSERT INTO user_account_erasure_workflows
          (operation_id, user_account_id, status, completed_at)
         VALUES ($1, $2, 'accepted', NULL)
         ON CONFLICT (user_account_id) DO NOTHING`,
        [candidateOperationId, userAccountId],
      );
      const [workflow] = await authQueryRows<{ operation_id: string }>(
        transaction,
        'SELECT operation_id FROM user_account_erasure_workflows WHERE user_account_id = $1 FOR UPDATE',
        [userAccountId],
      );
      if (workflow === undefined)
        throw internalError('Account erasure workflow is unavailable');
      const operationId = workflow.operation_id;
      await authQueryRows(
        transaction,
        `UPDATE user_account_erasure_workflows
         SET status = $2,
             updated_at = now(),
             completed_at = CASE WHEN $2 = 'completed' THEN now() ELSE NULL END
         WHERE operation_id = $1`,
        [
          operationId,
          Object.values(stores).every(confirmedErasure)
            ? 'completed'
            : 'action_required',
        ],
      );
      for (const stepName of ERASURE_STEP_NAMES) {
        const status = stores[stepName];
        const durableStatus = status === 'in progress' ? 'unresolved' : status;
        await authQueryRows(
          transaction,
          `INSERT INTO user_account_erasure_steps
            (operation_id, step_name, status, attempts, completion_evidence)
           VALUES ($1, $2, $3, 1, $4::jsonb)
           ON CONFLICT (operation_id, step_name) DO UPDATE SET
             status = EXCLUDED.status,
             attempts = CASE
               WHEN user_account_erasure_steps.status = 'completed'
                 THEN user_account_erasure_steps.attempts
               ELSE user_account_erasure_steps.attempts + 1
             END,
             completion_evidence = EXCLUDED.completion_evidence,
             updated_at = now()`,
          [
            operationId,
            stepName,
            confirmedErasure(status) ? 'completed' : durableStatus,
            JSON.stringify({ status }),
          ],
        );
      }
    });
  }

  async close(): Promise<void> {
    await this.client.close?.();
  }
}
