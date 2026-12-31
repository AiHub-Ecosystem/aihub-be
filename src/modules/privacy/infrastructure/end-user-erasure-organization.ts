import { internalError } from '@/common/errors/app-error';
import {
  type JavaScriptValue,
  type PrismaClient,
  type RawRowCodecs,
  organizationTransaction,
  postgresError,
  recordSecurityJournalEntry,
} from '@/modules/persistence/persistence.module';
import type {
  OrganizationEndUserErasureOperation,
  OrganizationErasureAccess,
  StartOrganizationEndUserErasureInput,
  StartOrganizationEndUserErasureResult,
} from '@/modules/privacy/application/end-user-erasure-requests.port';
import type {
  ErasureEnvironment,
  ErasureStepName,
  ErasureStepStatus,
  WorkflowStatus,
} from '@/modules/privacy/domain/end-user-erasure-steps';
import { queryRows } from './end-user-erasure-sql';
import { startEndUserErasureInTransaction } from './end-user-erasure-start';

export type { OrganizationErasureAccess };

const STARTED_WORKFLOW_CODECS = {
  status: 'pg/text@1',
  created_at: 'pg/timestamptz-date@1',
} satisfies RawRowCodecs;

const ORGANIZATION_WORKFLOW_CODECS = {
  operation_id: 'pg/text@1',
  status: 'pg/text@1',
  created_at: 'pg/timestamptz-date@1',
  updated_at: 'pg/timestamptz-date@1',
  completed_at: { codecId: 'pg/timestamptz-date@1', nullable: true },
} satisfies RawRowCodecs;

const ORGANIZATION_STEP_CODECS = {
  environment: 'pg/text@1',
  step_name: 'pg/text@1',
  status: 'pg/text@1',
  updated_at: 'pg/timestamptz-date@1',
} satisfies RawRowCodecs;

export async function startOrganizationEndUserErasure(
  client: PrismaClient,
  access: OrganizationErasureAccess,
  input: StartOrganizationEndUserErasureInput,
): Promise<StartOrganizationEndUserErasureResult> {
  return organizationTransaction(
    client,
    input.organizationId,
    async (transaction) => {
      if (
        !(await access.authorizeActiveManager(
          transaction,
          input.organizationId,
          input.actorUserId,
        ))
      ) {
        return { kind: 'caller_not_authorized' as const };
      }

      const result = await startEndUserErasureInTransaction(transaction, {
        organizationId: input.organizationId,
        endUserId: input.endUserId,
        reason: input.reference,
        requestedBy: input.actorUserId,
      });
      if (result.created) {
        await recordSecurityJournalEntry(transaction, {
          act: 'customer_end_user.erasure_started',
          organizationId: input.organizationId,
          state: {
            endUserId: input.endUserId,
            operationId: result.operationId,
          },
        });
        await access.recordStartedAudit(transaction, {
          organizationId: input.organizationId,
          actorUserId: input.actorUserId,
          operationId: result.operationId,
          requestId: input.requestId,
          occurredAt: input.occurredAt,
        });
      }

      const [workflow] = await queryRows<{
        status: WorkflowStatus;
        created_at: Date;
      }>(
        transaction,
        `SELECT status, created_at FROM end_user_erasure_workflows
         WHERE organization_id = $1 AND operation_id = $2`,
        [input.organizationId, result.operationId],
        STARTED_WORKFLOW_CODECS,
      );
      if (workflow === undefined) {
        throw internalError('End-user erasure workflow is unavailable');
      }
      return {
        kind: 'started' as const,
        operationId: result.operationId,
        status: workflow.status,
        created: result.created,
        createdAt: workflow.created_at,
      };
    },
  ).catch(async (error: JavaScriptValue) =>
    Promise.reject(postgresError(error)),
  );
}

export async function findOrganizationEndUserErasure(
  client: PrismaClient,
  organizationId: string,
  operationId: string,
): Promise<OrganizationEndUserErasureOperation | undefined> {
  const [workflow] = await queryRows<{
    operation_id: string;
    status: WorkflowStatus;
    created_at: Date;
    updated_at: Date;
    completed_at: Date | null;
  }>(
    client,
    `SELECT operation_id, status, created_at, updated_at, completed_at
     FROM end_user_erasure_workflows
     WHERE organization_id = $1 AND operation_id = $2`,
    [organizationId, operationId],
    ORGANIZATION_WORKFLOW_CODECS,
  );
  if (workflow === undefined) return undefined;

  const steps = await queryRows<{
    environment: ErasureEnvironment;
    step_name: ErasureStepName;
    status: ErasureStepStatus;
    updated_at: Date;
  }>(
    client,
    `SELECT environment, step_name, status, updated_at
     FROM end_user_erasure_steps
     WHERE operation_id = $1
     ORDER BY environment, step_name`,
    [workflow.operation_id],
    ORGANIZATION_STEP_CODECS,
  );
  return {
    operationId: workflow.operation_id,
    status: workflow.status,
    createdAt: workflow.created_at,
    updatedAt: workflow.updated_at,
    completedAt: workflow.completed_at,
    steps: steps.map((step) => ({
      environment: step.environment,
      stepName: step.step_name,
      status: step.status,
      updatedAt: step.updated_at,
    })),
  };
}
