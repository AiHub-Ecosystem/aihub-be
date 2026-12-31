import { internalError } from '@/common/errors/app-error';
import {
  confirmedErasure,
  erasureStatusFor,
  identityAlreadyErased,
  newErasurePlaceholder,
} from '@/modules/auth/shared/application/user-account-erasure';
import type {
  AccountErasureSubject,
  AccountOrganizationErasure,
  ErasureStoreStatus,
  IdentityErasureStores,
} from '@/modules/auth/shared/application/user-account-erasure.port';
import { param } from '@/modules/persistence/persistence.module';
import {
  type AuthRepositoryClient,
  type AuthTransactionClient,
  authQueryRows,
  authTransaction,
} from './auth-prisma';

const WORKFLOW_CODECS = { operation_id: 'pg/text@1' } as const;
const STEP_CODECS = {
  step_name: 'pg/text@1',
  status: 'pg/text@1',
  completion_evidence: { codecId: 'pg/jsonb@1', nullable: true },
} as const;
const USERNAME_CODECS = { username: 'pg/text@1' } as const;

export type EraseAccountEmail = (
  transaction: AuthTransactionClient,
  subject: AccountErasureSubject,
  after?: string,
) => Promise<{
  readonly status: ErasureStoreStatus;
  readonly cursor?: string;
}>;

// Each attempt examines a bounded number of outbox pages; its cursor resumes
// the rest, so this budget bounds one transaction rather than the backlog.
const ERASURE_TRANSACTION_OPTIONS = { timeout: 60_000 };

class UnconfirmedOutbox extends Error {
  constructor(
    readonly status: ErasureStoreStatus,
    readonly cursor?: string,
  ) {
    super('Email outbox erasure is incomplete');
  }
}

export function erasureEvidenceStatus(
  evidence: { status?: string } | null,
): ErasureStoreStatus {
  return evidence?.status === 'erased' || evidence?.status === 'already absent'
    ? evidence.status
    : 'failed';
}

export async function eraseAccountIdentity(
  client: AuthRepositoryClient,
  eraseEmail: EraseAccountEmail,
  organizations: AccountOrganizationErasure<AuthTransactionClient>,
  userAccountId: string,
  emailCursor?: string,
): Promise<IdentityErasureStores> {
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
      client,
      async (transaction) => {
        const [workflow] = await authQueryRows<{ operation_id: string }>(
          transaction,
          'SELECT operation_id FROM user_account_erasure_workflows WHERE user_account_id = $1',
          [userAccountId],
          WORKFLOW_CODECS,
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
          STEP_CODECS,
        );
        if (
          existingSteps.length === Object.keys(pending).length &&
          existingSteps.every(({ status }) => status === 'completed')
        ) {
          const statusFor = (stepName: keyof IdentityErasureStores) =>
            erasureEvidenceStatus(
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
          USERNAME_CODECS,
        );
        if (account === undefined)
          throw internalError('Closed User Account is unavailable');
        stage = 'auth_identities';
        const identities = await transaction.orm.public.AuthIdentity.where({
          userAccountId,
        })
          .select('canonicalEmail')
          .all();
        const canonicalEmails = [
          ...new Set(identities.map(({ canonicalEmail }) => canonicalEmail)),
        ].sort();
        if (identityAlreadyErased(account.username, canonicalEmails.length)) {
          stage = 'organization_audit_labels';
          const auditRows = await organizations.redactAccountAudit(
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
          await recordIdentityCompletion(
            transaction,
            workflow.operation_id,
            stores,
          );
          return stores;
        }
        const placeholder = newErasurePlaceholder();
        stage = 'organization_invitations';
        for (const email of canonicalEmails) {
          await organizations.lockInvitationRecipient(transaction, email);
        }
        stage = 'email_delivery_requests';
        const email = await eraseEmail(
          transaction,
          {
            id: userAccountId,
            username: account.username,
            canonicalEmails,
            placeholder,
          },
          emailCursor,
        );
        if (email.status === 'in progress') {
          // Commit the bounded page and its cursor: throwing here would roll
          // back the erasures the page just made.
          await authQueryRows(
            transaction,
            `UPDATE user_account_erasure_steps
             SET status = 'unresolved', last_error_code = 'outbox_busy',
                 completion_evidence = jsonb_build_object(
                   'status', 'in progress',
                   'recorded_at', now(),
                   'cursor', $3::text
                 ),
                 updated_at = now()
             WHERE operation_id = $1 AND step_name = $2`,
            [
              workflow.operation_id,
              'email_delivery_requests',
              param(email.cursor ?? null, { codecId: 'pg/text@1' }),
            ],
          );
          return {
            email_delivery_requests: 'in progress',
            organization_audit_labels: 'in progress',
            organization_invitations: 'in progress',
            auth_identities: 'in progress',
            user_accounts: 'in progress',
          };
        }
        if (!confirmedErasure(email.status))
          throw new UnconfirmedOutbox(email.status, email.cursor);
        // The outbox was not exhaustively scanned: keep the step resumable
        // instead of reporting the account erased from a partial pass.
        if (email.cursor !== undefined && email.cursor !== emailCursor)
          throw new UnconfirmedOutbox('in progress', email.cursor);
        stage = 'organization_audit_labels';
        const auditRows = await organizations.redactAccountAudit(
          transaction,
          canonicalEmails,
          userAccountId,
        );
        stage = 'organization_invitations';
        const invitations = await organizations.eraseAccountInvitations(
          transaction,
          canonicalEmails,
        );
        stage = 'auth_identities';
        const count = await transaction.orm.public.AuthIdentity.where({
          userAccountId,
        }).deleteAndCount();
        stage = 'user_accounts';
        await transaction.orm.public.UserAccount.where({
          id: userAccountId,
        }).updateFirst({ username: placeholder, updatedAt: new Date() });
        const stores = {
          email_delivery_requests: email.status,
          organization_audit_labels: erasureStatusFor(auditRows),
          organization_invitations: erasureStatusFor(invitations),
          auth_identities: erasureStatusFor(count),
          user_accounts: 'erased',
        } satisfies Record<keyof typeof pending, ErasureStoreStatus>;
        await recordIdentityCompletion(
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
      client,
      `UPDATE user_account_erasure_steps
       SET status = $3, attempts = attempts + 1, last_error_code = $4,
           completion_evidence = jsonb_build_object(
             'status', $5::text,
             'recorded_at', now(),
             'cursor', $6::text
           ),
           claimed_by = NULL, lease_expires_at = NULL, updated_at = now()
       WHERE operation_id = (SELECT operation_id FROM user_account_erasure_workflows WHERE user_account_id = $1)
         AND step_name = $2 AND status <> 'completed'`,
      [
        userAccountId,
        stage,
        status === 'in progress' ? 'unresolved' : 'failed',
        code,
        status,
        param(
          error instanceof UnconfirmedOutbox ? (error.cursor ?? null) : null,
          { codecId: 'pg/text@1' },
        ),
      ],
    );
    return stores;
  }
}

async function recordIdentityCompletion(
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
