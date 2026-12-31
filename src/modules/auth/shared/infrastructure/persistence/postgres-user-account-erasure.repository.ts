import { internalError } from '@/common/errors/app-error';
import { erasureStatusFor } from '@/modules/auth/shared/application/user-account-erasure';
import {
  param,
  recordSecurityJournalEntry,
} from '@/modules/persistence/persistence.module';
import { ulid } from 'ulid';

import type {
  AccountOrganizationErasure,
  CredentialErasureStores,
  ErasureStoreStatus,
  IdentityErasureStores,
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

import {
  type EraseAccountEmail,
  eraseAccountIdentity,
  erasureEvidenceStatus,
} from './postgres-user-account-erasure-identity';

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
const RESTARTABLE_ERASURE_STATUSES = [
  'accepted',
  'abandoned',
  'action_required',
] as const;
const WORKFLOW_CODECS = { operation_id: 'pg/text@1' } as const;
const STATUS_CODECS = { status: 'pg/text@1' } as const;
const STEP_CODECS = {
  status: 'pg/text@1',
  completion_evidence: { codecId: 'pg/jsonb@1', nullable: true },
} as const;
const CURSOR_CODECS = {
  cursor: { codecId: 'pg/text@1', nullable: true },
} as const;
const CLAIM_CODECS = { claim_token: 'pg/text@1' } as const;
const STEP_NAME_CODECS = { step_name: 'pg/text@1' } as const;
export class PostgresUserAccountErasureRepository
  implements UserAccountErasureStore
{
  constructor(
    private readonly client: AuthRepositoryClient & { close?(): Promise<void> },
    private readonly eraseEmail: EraseAccountEmail,
    private readonly organizations: AccountOrganizationErasure<AuthTransactionClient>,
  ) {}

  async accountStatus(userAccountId: string): Promise<string | undefined> {
    const account = await this.client.orm.public.UserAccount.where({
      id: userAccountId,
    })
      .select('status')
      .first();
    return account?.status;
  }

  async beginWorkflow(userAccountId: string): Promise<void> {
    await authTransaction(this.client, async (transaction) => {
      const operationId = `uae_${ulid()}`;
      const [previous] = await authQueryRows<{ status: string }>(
        transaction,
        'SELECT status FROM user_account_erasure_workflows WHERE user_account_id = $1 FOR UPDATE',
        [userAccountId],
        STATUS_CODECS,
      );
      await authQueryRows(
        transaction,
        `INSERT INTO user_account_erasure_workflows
          (operation_id, user_account_id, status)
         VALUES ($1, $2, 'in_progress')
         ON CONFLICT (user_account_id) DO UPDATE SET
           status = CASE
             WHEN user_account_erasure_workflows.status = ANY($3::text[])
               THEN 'in_progress'
             ELSE user_account_erasure_workflows.status
           END,
           updated_at = now()`,
        [operationId, userAccountId, RESTARTABLE_ERASURE_STATUSES],
      );
      const [workflow] = await authQueryRows<{ operation_id: string }>(
        transaction,
        'SELECT operation_id FROM user_account_erasure_workflows WHERE user_account_id = $1 FOR UPDATE',
        [userAccountId],
        WORKFLOW_CODECS,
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
      const started =
        workflow.operation_id === operationId ||
        (previous !== undefined &&
          RESTARTABLE_ERASURE_STATUSES.some(
            (status) => status === previous.status,
          ));
      if (started) {
        await recordSecurityJournalEntry(transaction, {
          act: 'user.erasure_started',
          userAccountId,
          state: {},
        });
      }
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
          WORKFLOW_CODECS,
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
          STEP_CODECS,
        );
        if (step?.status === 'completed')
          return erasureEvidenceStatus(step.completion_evidence);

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
          user_mfa_factors: async () =>
            transaction.orm.public.UserMfaFactor.where(where).deleteAndCount(),
          user_mfa_recovery_codes: async () =>
            transaction.orm.public.UserMfaRecoveryCode.where(
              where,
            ).deleteAndCount(),
          refresh_tokens: async () =>
            transaction.orm.public.RefreshToken.where(where).deleteAndCount(),
          web_sessions: async () =>
            transaction.orm.public.WebSession.where(where).deleteAndCount(),
          email_verification_tokens: async () =>
            transaction.orm.public.EmailVerificationToken.where(
              where,
            ).deleteAndCount(),
          password_reset_tokens: async () =>
            transaction.orm.public.PasswordResetToken.where(
              where,
            ).deleteAndCount(),
        } satisfies Record<
          keyof CredentialErasureStores,
          () => Promise<number>
        >;
        const count = await erasers[stepName]();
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
        STEP_CODECS,
      );
      return step?.status === 'completed'
        ? erasureEvidenceStatus(step.completion_evidence)
        : 'failed';
    }
  }

  async eraseIdentity(userAccountId: string): Promise<IdentityErasureStores> {
    const [checkpoint] = await authQueryRows<{
      readonly cursor: string | null;
    }>(
      this.client,
      `SELECT step.completion_evidence->>'cursor' AS cursor
       FROM user_account_erasure_steps step
       WHERE step.operation_id = (
         SELECT operation_id FROM user_account_erasure_workflows
         WHERE user_account_id = $1
       ) AND step.step_name = 'email_delivery_requests'`,
      [userAccountId],
      CURSOR_CODECS,
    );
    return eraseAccountIdentity(
      this.client,
      this.eraseEmail,
      this.organizations,
      userAccountId,
      checkpoint?.cursor ?? undefined,
    );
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
        CLAIM_CODECS,
      );
      if (claimed !== undefined)
        return { kind: 'claimed' as const, claimToken: claimed.claim_token };
      const [step] = await authQueryRows<{
        status: string;
        completion_evidence: { status?: string } | null;
      }>(
        transaction,
        `SELECT status, completion_evidence FROM user_account_erasure_steps
         WHERE operation_id = (SELECT operation_id FROM user_account_erasure_workflows WHERE user_account_id = $1)
           AND step_name = $2`,
        [userAccountId, stepName],
        STEP_CODECS,
      );
      const status = step?.status;
      return {
        kind: 'settled' as const,
        status:
          status === 'completed' &&
          (step?.completion_evidence?.status === 'already absent' ||
            step?.completion_evidence?.status === 'erased')
            ? step.completion_evidence.status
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
          param(
            errorCode ?? (status === 'in progress' ? 'outcome_unknown' : null),
            { codecId: 'pg/text@1' },
          ),
          claimToken,
        ],
        STEP_NAME_CODECS,
      );
    });
    return rows.length > 0;
  }

  async finalizeWorkflow(userAccountId: string): Promise<void> {
    await authQueryRows(
      this.client,
      `UPDATE user_account_erasure_workflows AS workflow
       SET status = CASE WHEN EXISTS (
         SELECT 1 FROM user_account_erasure_steps
         WHERE operation_id = workflow.operation_id
           AND status IN ('failed', 'unresolved', 'action_required')
       ) THEN 'action_required'
       WHEN EXISTS (
         SELECT 1 FROM user_account_erasure_steps
         WHERE operation_id = workflow.operation_id AND status <> 'completed'
       ) THEN 'in_progress'
       ELSE 'completed' END,
       completed_at = CASE WHEN NOT EXISTS (
         SELECT 1 FROM user_account_erasure_steps
         WHERE operation_id = workflow.operation_id AND status <> 'completed'
       ) THEN COALESCE(completed_at, now()) ELSE NULL END,
       updated_at = now()
       WHERE user_account_id = $1`,
      [userAccountId],
    );
  }

  async close(): Promise<void> {
    await this.client.close();
  }
}
