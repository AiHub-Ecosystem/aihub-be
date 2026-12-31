import {
  type PrismaClient,
  type PrismaTransactionClient,
  executeRaw,
} from '@/modules/persistence/persistence.module';

import type { NewSpeakingGradingJob } from '@/modules/speaking/grading-jobs/application/speaking-grading-job';

export async function insertSpeakingGradingJob(
  client: PrismaClient | PrismaTransactionClient,
  job: NewSpeakingGradingJob,
): Promise<void> {
  await executeRaw(
    client,
    `INSERT INTO speaking_grading_jobs (job_id, organization_id, end_user_id, environment, api_key_id, quota_tracked, quota_unverified, max_concurrent, audio_asset_id, part, question_id, prompt_text, test_type, test_code, part_result_id, idempotency_key, idempotency_fingerprint, status, created_at, identity_mode, quota_reservation_active) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, decode($17, 'hex'), 'queued', $18, $19, $20)`,
    [
      job.jobId,
      job.organizationId,
      job.endUserId,
      job.environment,
      job.apiKeyId,
      job.quotaTracked,
      job.quotaUnverified,
      job.maxConcurrent,
      job.audioAssetId,
      job.request.part,
      job.request.questionId,
      job.request.promptText ?? null,
      job.request.testType ?? null,
      job.request.testCode ?? null,
      job.request.partResultId ?? null,
      job.idempotencyKey ?? null,
      job.idempotencyFingerprint ?? null,
      job.createdAt,
      job.identityMode,
      job.quotaTracked,
    ],
  );
}
