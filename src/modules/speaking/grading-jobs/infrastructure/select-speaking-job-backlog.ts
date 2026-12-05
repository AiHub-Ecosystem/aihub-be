import { databaseUnavailableError } from '@/common/postgres/postgres-unavailable-error';
import type { SpeakingAudioEnvironment } from '@/modules/speaking/audio/domain/speaking-audio-asset';
import { SPEAKING_GRADING_JOB_POLICY } from '@/modules/speaking/grading-jobs/application/speaking-grading-job.policy';
import type { SpeakingGradingJobBacklog } from '@/modules/speaking/grading-jobs/application/speaking-grading-job.port';
import type { Prisma } from '@prisma-client/client';

export async function selectSpeakingJobBacklog(
  transaction: Prisma.TransactionClient,
  input: {
    readonly organizationId: string;
    readonly environment: SpeakingAudioEnvironment;
  },
): Promise<SpeakingGradingJobBacklog> {
  // Claims have a fixed lease; infer their start without a new persisted timestamp.
  const rows = await transaction.$queryRawUnsafe<
    readonly {
      organizationCount: bigint;
      environmentCount: bigint;
      oldestRunningAt: Date | null;
    }[]
  >(
    `SELECT count(*) FILTER (WHERE organization_id = $1) AS "organizationCount",
            count(*) AS "environmentCount",
            min(COALESCE(dispatch_started_at, lease_expires_at - ($3::double precision * interval '1 millisecond'), created_at))
              FILTER (WHERE organization_id = $1 AND status = 'running') AS "oldestRunningAt"
     FROM speaking_grading_jobs
     WHERE environment = $2 AND status IN ('queued', 'running')`,
    input.organizationId,
    input.environment,
    SPEAKING_GRADING_JOB_POLICY.claimLeaseMs,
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
