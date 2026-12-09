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
  UserAccountErasureStatus,
  UserAccountErasureStepClaim,
  UserAccountErasureStore,
  UserAccountErasureStores,
} from '@/modules/auth/shared/application/user-account-erasure.port';
import {
  type AuthRepositoryClient,
  type AuthTransactionClient,
  authQueryRows,
  authTransaction,
} from './auth-prisma';
import { readUserAccountErasureStatus } from './postgres-user-account-erasure-status';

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

  readStatus(
    userAccountId: string,
  ): Promise<UserAccountErasureStatus | undefined> {
    return readUserAccountErasureStatus(this.client, userAccountId);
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
             WHEN user_account_erasure_workflows.status IN ('accepted', 'abandoned', 'action_required')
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

  async eraseCredential(
    userAccountId: string,
    stepName: keyof CredentialErasureStores,
  ): Promise<ErasureStoreStatus> {
    const worker = `uae_worker_${ulid()}`;
    try {
      return await authTransaction(this.client, async (transaction) => {
        const [workflow] = await authQueryRows<{ operation_id: string }>(
          transaction,
          'SELECT operation_id FROM user_account_erasure_workflows WHERE user_account_id = $1',
          [userAccountId],
        );
        if (workflow === undefined)
          throw internalError('Account erasure workflow is unavailable');
        const [step] = await authQueryRows<{
          status: string;
          completion_evidence: { status?: string } | null;
        }>(
          transaction,
          `SELECT status, completion_evidence FROM user_account_erasure_steps
           WHERE operation_id = $1 AND step_name = $2 FOR UPDATE`,
          [workflow.operation_id, stepName],
        );
        if (step?.status === 'completed')
          return this.evidenceStatus(step.completion_evidence);

        await authQueryRows(
          transaction,
          `UPDATE user_account_erasure_steps
           SET status = 'running', attempts = attempts + 1, claim_token = claim_token + 1,
               claimed_by = $3, lease_expires_at = NULL, updated_at = now()
           WHERE operation_id = $1 AND step_name = $2`,
          [workflow.operation_id, stepName, worker],
        );
        const where = { userAccountId };
        const erasers = {
          user_mfa_factors: () =>
            transaction.userMfaFactor.deleteMany({ where }),
          user_mfa_recovery_codes: () =>
            transaction.userMfaRecoveryCode.deleteMany({ where }),
          refresh_tokens: () => transaction.refreshToken.deleteMany({ where }),
          web_sessions: () => transaction.webSession.deleteMany({ where }),
          email_verification_tokens: () =>
            transaction.emailVerificationToken.deleteMany({ where }),
          password_reset_tokens: () =>
            transaction.passwordResetToken.deleteMany({ where }),
        } satisfies Record<
          keyof CredentialErasureStores,
          () => Promise<{ count: number }>
        >;
        const { count } = await erasers[stepName]();
        const status = erasureStatusFor(count);
        await authQueryRows(
          transaction,
          `UPDATE user_account_erasure_steps
           SET status = 'completed', last_error_code = NULL,
               completion_evidence = jsonb_build_object('status', $3::text, 'recorded_at', now()),
               claimed_by = NULL, lease_expires_at = NULL, updated_at = now()
           WHERE operation_id = $1 AND step_name = $2`,
          [workflow.operation_id, stepName, status],
        );
        return status;
      });
    } catch {
      const [step] = await authQueryRows<{
        status: string;
        completion_evidence: { status?: string } | null;
      }>(
        this.client,
        `UPDATE user_account_erasure_steps
         SET status = CASE WHEN status = 'completed' THEN status ELSE 'failed' END,
             attempts = CASE WHEN status = 'completed' THEN attempts ELSE attempts + 1 END,
             last_error_code = CASE WHEN status = 'completed' THEN last_error_code ELSE 'database_error' END,
             completion_evidence = CASE WHEN status = 'completed' THEN completion_evidence
             ELSE jsonb_build_object('status', 'failed', 'recorded_at', now()) END,
             claimed_by = NULL, lease_expires_at = NULL, updated_at = now()
         WHERE operation_id = (SELECT operation_id FROM user_account_erasure_workflows WHERE user_account_id = $1)
           AND step_name = $2
         RETURNING status, completion_evidence`,
        [userAccountId, stepName],
      );
      return step?.status === 'completed'
        ? this.evidenceStatus(step.completion_evidence)
        : 'failed';
    }
  }

  private evidenceStatus(
    evidence: { status?: string } | null,
  ): ErasureStoreStatus {
    return evidence?.status === 'erased' ||
      evidence?.status === 'already absent'
      ? evidence.status
      : 'failed';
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
          const [workflow] = await authQueryRows<{ operation_id: string }>(
            transaction,
            'SELECT operation_id FROM user_account_erasure_workflows WHERE user_account_id = $1',
            [userAccountId],
          );
          if (workflow === undefined)
            throw internalError('Account erasure workflow is unavailable');
          const existingSteps = await authQueryRows<{
            step_name: keyof IdentityErasureStores;
            status: string;
            completion_evidence: { status?: string } | null;
          }>(
            transaction,
            `SELECT step_name, status, completion_evidence
             FROM user_account_erasure_steps
             WHERE operation_id = $1 AND step_name = ANY($2::text[])
             FOR UPDATE`,
            [workflow.operation_id, Object.keys(pending)],
          );
          if (
            existingSteps.length === Object.keys(pending).length &&
            existingSteps.every(({ status }) => status === 'completed')
          ) {
            const statusFor = (stepName: keyof IdentityErasureStores) =>
              this.evidenceStatus(
                existingSteps.find((step) => step.step_name === stepName)
                  ?.completion_evidence ?? null,
              );
            return {
              email_delivery_requests: statusFor('email_delivery_requests'),
              organization_audit_labels: statusFor('organization_audit_labels'),
              organization_invitations: statusFor('organization_invitations'),
              auth_identities: statusFor('auth_identities'),
              user_accounts: statusFor('user_accounts'),
            };
          }
          await authQueryRows(
            transaction,
            `UPDATE user_account_erasure_steps
             SET status = 'running', attempts = attempts + 1,
                 claim_token = claim_token + 1, last_error_code = NULL,
                 claimed_by = NULL, lease_expires_at = NULL, updated_at = now()
             WHERE operation_id = $1 AND step_name = ANY($2::text[])`,
            [workflow.operation_id, Object.keys(pending)],
          );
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
            const stores = {
              email_delivery_requests: 'already absent',
              organization_audit_labels: erasureStatusFor(auditRows),
              organization_invitations: 'already absent',
              auth_identities: 'already absent',
              user_accounts: 'already absent',
            } satisfies Record<keyof typeof pending, ErasureStoreStatus>;
            await this.recordIdentityCompletion(
              transaction,
              workflow.operation_id,
              stores,
            );
            return stores;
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
          const stores = {
            email_delivery_requests: emailStatus,
            organization_audit_labels: erasureStatusFor(auditRows),
            organization_invitations: erasureStatusFor(invitations),
            auth_identities: erasureStatusFor(count),
            user_accounts: 'erased',
          } satisfies Record<keyof typeof pending, ErasureStoreStatus>;
          await this.recordIdentityCompletion(
            transaction,
            workflow.operation_id,
            stores,
          );
          return stores;
        },
        ERASURE_TRANSACTION_OPTIONS,
      );
    } catch (error) {
      const stores = {
        ...pending,
        [stage]: error instanceof UnconfirmedOutbox ? error.status : 'failed',
      };
      const status = stores[stage];
      const code =
        error instanceof UnconfirmedOutbox
          ? status === 'in progress'
            ? 'outbox_busy'
            : 'outbox_unavailable'
          : 'identity_erasure_failed';
      await authQueryRows(
        this.client,
        `UPDATE user_account_erasure_steps
         SET status = $3, attempts = attempts + 1, last_error_code = $4,
             completion_evidence = jsonb_build_object('status', $5::text, 'recorded_at', now()),
             claimed_by = NULL, lease_expires_at = NULL, updated_at = now()
         WHERE operation_id = (SELECT operation_id FROM user_account_erasure_workflows WHERE user_account_id = $1)
           AND step_name = $2 AND status <> 'completed'`,
        [
          userAccountId,
          stage,
          status === 'in progress' ? 'unresolved' : 'failed',
          code,
          status,
        ],
      );
      return stores;
    }
  }

  private async recordIdentityCompletion(
    transaction: AuthTransactionClient,
    operationId: string,
    stores: IdentityErasureStores,
  ): Promise<void> {
    for (const stepName of [
      'email_delivery_requests',
      'organization_audit_labels',
      'organization_invitations',
      'auth_identities',
      'user_accounts',
    ] as const) {
      await authQueryRows(
        transaction,
        `UPDATE user_account_erasure_steps
         SET status = 'completed', last_error_code = NULL,
             completion_evidence = jsonb_build_object('status', $3::text, 'recorded_at', now()),
             claimed_by = NULL, lease_expires_at = NULL, updated_at = now()
         WHERE operation_id = $1 AND step_name = $2`,
        [operationId, stepName, stores[stepName]],
      );
    }
  }

  async claimStep(
    userAccountId: string,
    stepName: keyof UserAccountErasureStores,
  ): Promise<UserAccountErasureStepClaim> {
    const worker = `uae_worker_${ulid()}`;
    const lease = new Date(Date.now() + 60_000);
    return authTransaction(this.client, async (transaction) => {
      const [claimed] = await authQueryRows<{
        claim_token: string;
      }>(
        transaction,
        `UPDATE user_account_erasure_steps
         SET status = 'running', attempts = attempts + 1, claimed_by = $3,
             claim_token = claim_token + 1, lease_expires_at = $4, updated_at = now()
         WHERE operation_id = (SELECT operation_id FROM user_account_erasure_workflows WHERE user_account_id = $1)
           AND step_name = $2
           AND status <> 'completed'
           AND (lease_expires_at IS NULL OR lease_expires_at <= now())
         RETURNING claim_token::text`,
        [userAccountId, stepName, worker, lease],
      );
      if (claimed !== undefined)
        return { kind: 'claimed' as const, claimToken: claimed.claim_token };
      const [step] = await authQueryRows<{
        status: string;
        completion_evidence: { status?: string } | null;
      }>(
        transaction,
        `SELECT status, completion_evidence FROM user_account_erasure_steps
         WHERE operation_id = (SELECT operation_id FROM user_account_erasure_workflows WHERE user_account_id = $1) AND step_name = $2`,
        [userAccountId, stepName],
      );
      const status = step?.status;
      return {
        kind: 'settled' as const,
        status:
          status === 'completed' &&
          (step?.completion_evidence?.status === 'already absent' ||
            step?.completion_evidence?.status === 'erased')
            ? (step.completion_evidence.status as ErasureStoreStatus)
            : status === 'running' ||
                status === 'unresolved' ||
                status === 'action_required'
              ? 'in progress'
              : 'failed',
      } as const;
    });
  }

  async recordStep(
    userAccountId: string,
    stepName: keyof UserAccountErasureStores,
    claimToken: string,
    status: ErasureStoreStatus,
    errorCode?: string,
  ): Promise<boolean> {
    const rows = await authTransaction(this.client, async (transaction) => {
      return authQueryRows(
        transaction,
        `UPDATE user_account_erasure_steps
         SET status = CASE WHEN $3::text IN ('erased', 'already absent') THEN 'completed'
                           WHEN $3::text = 'failed' THEN 'failed' ELSE 'unresolved' END,
             last_error_code = $4::text,
             completion_evidence = jsonb_build_object('status', $3::text, 'recorded_at', now()),
             claimed_by = NULL, lease_expires_at = NULL, updated_at = now()
         WHERE operation_id = (SELECT operation_id FROM user_account_erasure_workflows WHERE user_account_id = $1)
           AND step_name = $2 AND claim_token::text = $5::text AND status = 'running'
         RETURNING step_name`,
        [
          userAccountId,
          stepName,
          status,
          errorCode ?? (status === 'in progress' ? 'outcome_unknown' : null),
          claimToken,
        ],
      );
    });
    return rows.length > 0;
  }

  async finalizeWorkflow(userAccountId: string): Promise<void> {
    await authQueryRows(
      this.client,
      `UPDATE user_account_erasure_workflows AS workflow
       SET status = CASE WHEN EXISTS (
         SELECT 1 FROM user_account_erasure_steps WHERE operation_id = workflow.operation_id
           AND status IN ('failed', 'unresolved', 'action_required')
       ) THEN 'action_required'
       WHEN EXISTS (
         SELECT 1 FROM user_account_erasure_steps WHERE operation_id = workflow.operation_id AND status <> 'completed'
       ) THEN 'in_progress'
       ELSE 'completed' END,
       completed_at = CASE WHEN NOT EXISTS (
         SELECT 1 FROM user_account_erasure_steps WHERE operation_id = workflow.operation_id AND status <> 'completed'
       ) THEN COALESCE(completed_at, now()) ELSE NULL END,
       updated_at = now()
       WHERE user_account_id = $1`,
      [userAccountId],
    );
  }

  async close(): Promise<void> {
    await this.client.close?.();
  }
}
