import type { UserAccountErasureStatus } from '@/modules/auth/shared/application/user-account-erasure.port';
import { type AuthRepositoryClient, authQueryRows } from './auth-prisma';

const WORKFLOW_CODECS = {
  operation_id: 'pg/text@1',
  status: 'pg/text@1',
  created_at: 'pg/timestamptz-date@1',
  updated_at: 'pg/timestamptz-date@1',
  completed_at: { codecId: 'pg/timestamptz-date@1', nullable: true },
} as const;
const STEP_CODECS = {
  step_name: 'pg/text@1',
  status: 'pg/text@1',
  attempts: 'pg/int4@1',
  last_error_code: { codecId: 'pg/text@1', nullable: true },
  updated_at: 'pg/timestamptz-date@1',
  lease: 'pg/text@1',
} as const;

/**
 * Read-only projection of one durable erasure workflow (ADR-0231, #2310).
 * Selects only the columns an operator may see: never the claim owner,
 * completion evidence, or any personal payload.
 */
export async function readUserAccountErasureStatus(
  client: AuthRepositoryClient,
  userAccountId: string,
): Promise<UserAccountErasureStatus | undefined> {
  const [workflow] = await authQueryRows<{
    operation_id: string;
    status: string;
    created_at: Date;
    updated_at: Date;
    completed_at: Date | null;
  }>(
    client,
    `SELECT operation_id, status, created_at, updated_at, completed_at
     FROM user_account_erasure_workflows WHERE user_account_id = $1`,
    [userAccountId],
    WORKFLOW_CODECS,
  );
  if (workflow === undefined) return undefined;
  const steps = await authQueryRows<{
    step_name: string;
    status: string;
    attempts: number;
    last_error_code: string | null;
    updated_at: Date;
    lease: UserAccountErasureStatus['steps'][number]['lease'];
  }>(
    client,
    `SELECT step_name, status, attempts, last_error_code, updated_at,
            CASE WHEN lease_expires_at IS NULL THEN 'none'
                 WHEN lease_expires_at > now() THEN 'live'
                 ELSE 'expired' END AS lease
     FROM user_account_erasure_steps
     WHERE operation_id = $1 ORDER BY step_name`,
    [workflow.operation_id],
    STEP_CODECS,
  );
  return {
    operationId: workflow.operation_id,
    status: workflow.status,
    createdAt: workflow.created_at,
    updatedAt: workflow.updated_at,
    completedAt: workflow.completed_at,
    steps: steps.map((step) => ({
      stepName: step.step_name,
      status: step.status,
      attempts: step.attempts,
      lastErrorCode: step.last_error_code,
      updatedAt: step.updated_at,
      lease: step.lease,
    })),
  };
}
