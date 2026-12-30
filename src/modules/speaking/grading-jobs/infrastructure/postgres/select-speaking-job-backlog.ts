import { databaseUnavailableError } from '@/common/postgres/postgres-unavailable-error';
import {
  type PrismaTransactionClient,
  queryRawRows,
} from '@/modules/persistence/persistence.module';
import type { SpeakingAudioEnvironment } from '@/modules/speaking/audio/domain/speaking-audio-asset';
import { SPEAKING_GRADING_JOB_POLICY } from '@/modules/speaking/grading-jobs/application/speaking-grading-job.policy';
import type { SpeakingGradingJobBacklog } from '@/modules/speaking/grading-jobs/application/speaking-grading-job.port';

export async function selectSpeakingJobBacklog(
  transaction: PrismaTransactionClient,
  input: {
    readonly organizationId: string;
    readonly environment: SpeakingAudioEnvironment;
  },
): Promise<SpeakingGradingJobBacklog> {
  // Claims have a fixed lease; infer their start without a new persisted timestamp.
  const rows = await queryRawRows<{
    organizationCount: bigint;
    environmentCount: bigint;
    oldestRunningAt: Date | null;
  }>(
    transaction,
    `SELECT count(*) FILTER (WHERE organization_id = $1) AS "organizationCount",
            count(*) AS "environmentCount",
            min(COALESCE(dispatch_started_at, lease_expires_at - ($3::double precision * interval '1 millisecond'), created_at))
              FILTER (WHERE organization_id = $1 AND status = 'running') AS "oldestRunningAt"
     FROM speaking_grading_jobs
     WHERE environment = $2 AND status IN ('queued', 'running')`,
    [
      input.organizationId,
      input.environment,
      SPEAKING_GRADING_JOB_POLICY.claimLeaseMs,
    ],
    {
      organizationCount: 'pg/int8@1',
      environmentCount: 'pg/int8@1',
      oldestRunningAt: 'pg/timestamptz-date@1',
    },
  );
  const row = rows[0];
  if (row === undefined)
    throw databaseUnavailableError(
      undefined,
      'Speaking backlog aggregate is unavailable',
    );
  return {
    organizationCount: Number(row.organizationCount),
    environmentCount: Number(row.environmentCount),
    oldestRunningAt: row.oldestRunningAt,
  };
}
