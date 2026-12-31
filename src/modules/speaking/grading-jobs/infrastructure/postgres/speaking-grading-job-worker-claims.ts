import {
  type PrismaClient,
  queryRawRows,
} from '@/modules/persistence/persistence.module';

import type {
  SpeakingGradingJobRepositoryPort,
  SpeakingGradingJobWithOrganizationClass,
} from '@/modules/speaking/grading-jobs/application/speaking-grading-job.port';

import { SPEAKING_GRADING_JOB_EXPIRED } from '@/modules/speaking/grading-jobs/application/speaking-grading-job.policy';
import { jobColumns } from '@/modules/speaking/grading-jobs/infrastructure/postgres/speaking-grading-job-columns';
import {
  SPEAKING_GRADING_JOB_CLASSIFIED_ROW_CODECS,
  type SpeakingGradingJobClassifiedRow,
  requiredClassifiedJob,
} from '@/modules/speaking/grading-jobs/infrastructure/postgres/speaking-grading-job-row';

export async function claimSpeakingGradingJob(
  client: PrismaClient,
  input: Parameters<SpeakingGradingJobRepositoryPort['claim']>[0],
): Promise<SpeakingGradingJobWithOrganizationClass | undefined> {
  const rows = await queryRawRows<SpeakingGradingJobClassifiedRow>(
    client,
    `WITH expired AS (
       UPDATE speaking_grading_jobs
       SET status = 'failed', result = NULL, quota_reservation_active = false,
           completed_at = $2, lease_expires_at = NULL, error_code = $4,
           error_message = $5, error_retryable = $6
       WHERE job_id = $1 AND status = 'queued' AND created_at < $3
       RETURNING ${jobColumns()}
     ), claimed AS (
       UPDATE speaking_grading_jobs
       SET status = 'running', lease_expires_at = $7
       WHERE job_id = $1 AND status = 'queued' AND created_at >= $3
       RETURNING ${jobColumns()}
     ), claimed_or_expired AS (
       SELECT * FROM claimed
       UNION ALL
       SELECT * FROM expired
     )
     SELECT claimed_or_expired.*,
            organizations.created_by_user_account_id IS NOT NULL AS "selfServeOrganization"
     FROM claimed_or_expired
     LEFT JOIN organizations
       ON organizations.id = claimed_or_expired."organizationId"`,
    [
      input.jobId,
      input.now,
      input.expireBefore,
      SPEAKING_GRADING_JOB_EXPIRED.code,
      SPEAKING_GRADING_JOB_EXPIRED.message,
      SPEAKING_GRADING_JOB_EXPIRED.retryable,
      input.leaseExpiresAt,
    ],
    // @ts-expect-error This row includes a computed Organization projection.
    SPEAKING_GRADING_JOB_CLASSIFIED_ROW_CODECS,
  );
  return rows[0] === undefined ? undefined : requiredClassifiedJob(rows[0]);
}

export async function claimNextSpeakingGradingJob(
  client: PrismaClient,
  input: Parameters<SpeakingGradingJobRepositoryPort['claimNext']>[0],
): Promise<SpeakingGradingJobWithOrganizationClass | undefined> {
  const rows = await queryRawRows<SpeakingGradingJobClassifiedRow>(
    client,
    `WITH running_counts AS MATERIALIZED (
       SELECT organization_id, count(*) AS running_count
       FROM speaking_grading_jobs
       WHERE environment = $1 AND status = 'running'
       GROUP BY organization_id
     ), expired_candidate AS MATERIALIZED (
       SELECT queued.job_id
       FROM speaking_grading_jobs queued
       WHERE queued.environment = $1 AND queued.status = 'queued'
         AND queued.created_at < $4
       ORDER BY queued.created_at, queued.job_id
       FOR UPDATE OF queued SKIP LOCKED
       LIMIT 1
     ), expired AS (
       UPDATE speaking_grading_jobs
       SET status = 'failed', result = NULL, quota_reservation_active = false,
           completed_at = $2, lease_expires_at = NULL, error_code = $5,
           error_message = $6, error_retryable = $7
       WHERE job_id = (SELECT job_id FROM expired_candidate)
         AND status = 'queued'
       RETURNING ${jobColumns()}
     ), candidate AS MATERIALIZED (
       SELECT queued.job_id
       FROM speaking_grading_jobs queued
       LEFT JOIN running_counts
         ON running_counts.organization_id = queued.organization_id
       WHERE queued.environment = $1 AND queued.status = 'queued'
         AND queued.created_at >= $4
         AND COALESCE(running_counts.running_count, 0) < queued.max_concurrent
         AND NOT EXISTS (SELECT 1 FROM expired)
       ORDER BY COALESCE(running_counts.running_count, 0), queued.created_at
       FOR UPDATE OF queued SKIP LOCKED
       LIMIT 1
     ), claimed AS (
       UPDATE speaking_grading_jobs
       SET status = 'running', lease_expires_at = $3
       WHERE job_id = (SELECT job_id FROM candidate)
         AND status = 'queued' AND environment = $1
         AND created_at >= $4
       RETURNING ${jobColumns()}
     ), claimed_or_expired AS (
       SELECT * FROM claimed
       UNION ALL
       SELECT * FROM expired
     )
     SELECT claimed_or_expired.*,
            organizations.created_by_user_account_id IS NOT NULL AS "selfServeOrganization"
     FROM claimed_or_expired
     LEFT JOIN organizations
       ON organizations.id = claimed_or_expired."organizationId"`,
    [
      input.environment,
      input.now,
      input.leaseExpiresAt,
      input.expireBefore,
      SPEAKING_GRADING_JOB_EXPIRED.code,
      SPEAKING_GRADING_JOB_EXPIRED.message,
      SPEAKING_GRADING_JOB_EXPIRED.retryable,
    ],
    // @ts-expect-error This row includes a computed Organization projection.
    SPEAKING_GRADING_JOB_CLASSIFIED_ROW_CODECS,
  );
  return rows[0] === undefined ? undefined : requiredClassifiedJob(rows[0]);
}
