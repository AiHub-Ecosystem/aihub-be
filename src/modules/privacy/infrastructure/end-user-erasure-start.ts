import { ulid } from 'ulid';

import { internalError } from '@/common/errors/app-error';
import type { OrganizationTransactionClient } from '@/modules/persistence/persistence.module';
import type { EndUserErasureStore } from '@/modules/privacy/application/end-user-erasure.port';
import { END_USER_ERASURE_STEPS } from '@/modules/privacy/domain/end-user-erasure-steps';
import { FENCED_STATUSES, queryRows } from './end-user-erasure-sql';

export async function startEndUserErasureInTransaction(
  transaction: OrganizationTransactionClient,
  input: Parameters<EndUserErasureStore['start']>[0],
  journaledOperationId?: string,
): Promise<{ readonly operationId: string; readonly created: boolean }> {
  const subject = {
    organizationId: input.organizationId,
    endUserId: input.endUserId,
  };
  if (journaledOperationId !== undefined) {
    const [existing] = await queryRows<{ operation_id: string }>(
      transaction,
      `SELECT operation_id FROM end_user_erasure_workflows
       WHERE operation_id = $1 AND organization_id = $2 AND end_user_id = $3`,
      [journaledOperationId, input.organizationId, input.endUserId],
      { operation_id: 'pg/text@1' },
    );
    if (existing !== undefined)
      return { operationId: journaledOperationId, created: false };
  }
  const active = await queryRows<{ operation_id: string }>(
    transaction,
    `SELECT operation_id FROM end_user_erasure_workflows
     WHERE organization_id = $1 AND end_user_id = $2
       AND status IN ${FENCED_STATUSES}
     LIMIT 1`,
    [subject.organizationId, subject.endUserId],
    { operation_id: 'pg/text@1' },
  );
  if (active[0] !== undefined)
    return { operationId: active[0].operation_id, created: false };

  const operationId = journaledOperationId ?? `eue_${ulid()}`;
  await queryRows(
    transaction,
    `INSERT INTO end_user_erasure_workflows
       (operation_id, organization_id, end_user_id, status, reason, requested_by)
     VALUES ($1, $2, $3, 'in_progress', $4, $5)
     ON CONFLICT (organization_id, end_user_id)
       WHERE status IN ${FENCED_STATUSES} DO NOTHING`,
    [
      operationId,
      input.organizationId,
      input.endUserId,
      input.reason,
      input.requestedBy,
    ],
  );
  const inserted = await queryRows<{ operation_id: string }>(
    transaction,
    `SELECT operation_id FROM end_user_erasure_workflows
     WHERE organization_id = $1 AND end_user_id = $2
       AND status IN ${FENCED_STATUSES}
     LIMIT 1`,
    [subject.organizationId, subject.endUserId],
    { operation_id: 'pg/text@1' },
  );
  if (inserted[0] === undefined)
    throw internalError('End-user erasure workflow is unavailable');
  if (inserted[0].operation_id !== operationId)
    return { operationId: inserted[0].operation_id, created: false };

  await queryRows(
    transaction,
    `INSERT INTO end_user_erasure_steps (operation_id, environment, step_name)
     SELECT $1, environment, step_name
     FROM unnest($2::text[], $3::text[]) AS step(environment, step_name)
     ON CONFLICT (operation_id, environment, step_name) DO NOTHING`,
    [
      operationId,
      END_USER_ERASURE_STEPS.map((step) => step.environment),
      END_USER_ERASURE_STEPS.map((step) => step.name),
    ],
  );
  return { operationId, created: true };
}
