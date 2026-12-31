import {
  type PrismaClient,
  executeRaw,
} from '@/modules/persistence/persistence.module';

import {
  type ErasureEnvironment,
  HELD_BY,
} from '@/modules/privacy/domain/end-user-erasure-steps';

type SqlClient = Pick<PrismaClient, 'raw' | 'execute'>;

/**
 * Marks pending steps held while their control-plane holder is incomplete, so
 * the status reads `held` instead of a `pending` that can never be claimed.
 */
export async function markHeldSteps(
  client: SqlClient,
  environment: ErasureEnvironment,
): Promise<void> {
  await executeRaw(
    client,
    `UPDATE end_user_erasure_steps AS step
     SET status = 'held', updated_at = now()
     WHERE step.environment = $1 AND step.status = 'pending'
       AND $2::jsonb ? step.step_name
       AND NOT EXISTS (
         SELECT 1 FROM end_user_erasure_steps AS holder
         WHERE holder.operation_id = step.operation_id
           AND holder.environment = 'control_plane'
           AND holder.step_name = ($2::jsonb ->> step.step_name)
           AND holder.status = 'completed'
       )`,
    [environment, JSON.stringify(HELD_BY)],
  );
}
