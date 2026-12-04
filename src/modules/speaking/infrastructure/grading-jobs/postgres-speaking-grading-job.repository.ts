import type { ReleaseSandboxDispatchReservationsPort } from '@/modules/gateway/public/sandbox-dispatch-budget';
import type { QuotaCounterPort } from '@/modules/metering/public/quota-counter';
import { organizationTransaction } from '@/modules/persistence/persistence.module';
import type {
  NewSpeakingGradingJob,
  SpeakingGradingJob,
  SpeakingGradingJobError,
  SpeakingGradingJobOwner,
} from '@/modules/speaking/application/grading-jobs/speaking-grading-job';
import { SPEAKING_GRADING_JOB_EXPIRED } from '@/modules/speaking/application/grading-jobs/speaking-grading-job.policy';
import type {
  SpeakingGradingJobCreationOutcome,
  SpeakingGradingJobRepositoryPort,
  SpeakingGradingJobWithOrganizationClass,
} from '@/modules/speaking/application/grading-jobs/speaking-grading-job.port';
import type { SpeakingAudioEnvironment } from '@/modules/speaking/domain/speaking-audio-asset';
import type { Prisma, PrismaClient } from '@prisma-client/client';

import {
  type InFlightCountInput,
  type SpeakingGradingJobClassifiedRow,
  type SpeakingGradingJobRow,
  countInFlight,
  mapIdEnvironment,
  mapJob,
  requiredClassifiedJob,
  requiredJob,
  selectKeyedJob,
  selectOldestQueuedCreatedAt,
  settleQuotaReservation as settleQuotaReservationRow,
} from './speaking-grading-job-row';

import { createSpeakingJobWithAdmission } from './create-speaking-job-with-admission';
import { insertSpeakingGradingJob } from './insert-speaking-grading-job';
import { jobColumns } from './speaking-grading-job-columns';
import { throwStoreUnavailable } from './speaking-grading-job-store-errors';

export class PostgresSpeakingGradingJobRepository
  implements SpeakingGradingJobRepositoryPort
{
  constructor(
    private readonly client: PrismaClient,
    private readonly releaseSandboxDispatchReservations: ReleaseSandboxDispatchReservationsPort,
    private readonly quotaCounter: Pick<QuotaCounterPort, 'read'>,
  ) {}

  /** Request-serving access declares its Organization before any statement. */
  private scoped<T>(
    organizationId: string,
    callback: (transaction: Prisma.TransactionClient) => Promise<T>,
  ): Promise<T> {
    return this.run(() =>
      organizationTransaction(this.client, organizationId, callback),
    );
  }

  async create(job: NewSpeakingGradingJob): Promise<void> {
    await this.scoped(job.organizationId, (transaction) =>
      insertSpeakingGradingJob(transaction, job),
    );
  }

  async createWithAdmission(
    input: Parameters<
      SpeakingGradingJobRepositoryPort['createWithAdmission']
    >[0],
  ): Promise<SpeakingGradingJobCreationOutcome> {
    return createSpeakingJobWithAdmission(
      this.client,
      input,
      this.quotaCounter,
    );
  }

  async findOwned(
    owner: SpeakingGradingJobOwner,
    jobId: string,
  ): Promise<SpeakingGradingJob | undefined> {
    return this.scoped(owner.organizationId, async (transaction) => {
      const rows = await transaction.$queryRawUnsafe<
        readonly SpeakingGradingJobRow[]
      >(
        `SELECT ${jobColumns()} FROM speaking_grading_jobs WHERE job_id = $1 AND organization_id = $2 AND end_user_id = $3 AND environment = $4`,
        jobId,
        owner.organizationId,
        owner.endUserId,
        owner.environment,
      );
      return mapJob(rows[0]);
    });
  }

  async eraseByEndUser(input: {
    readonly organizationId: string;
    readonly endUserId: string;
  }): Promise<number> {
    return this.scoped(input.organizationId, async (transaction) => {
      // DELETE and the dispatch mark lock the same row, so this sees which won.
      const erased = await transaction.$queryRawUnsafe<
        readonly { readonly refundableJobId: string | null }[]
      >(
        `DELETE FROM speaking_grading_jobs
         WHERE organization_id = $1 AND end_user_id = $2
         RETURNING CASE WHEN environment = 'sandbox' AND dispatch_started_at IS NULL
           THEN job_id END AS "refundableJobId"`,
        input.organizationId,
        input.endUserId,
      );
      const refundableIds = erased
        .map((job) => job.refundableJobId)
        .filter((id) => id !== null);
      if (refundableIds.length > 0) {
        await this.releaseSandboxDispatchReservations(
          transaction,
          input.organizationId,
          refundableIds,
          new Date(),
        );
      }
      return erased.length;
    });
  }

  async findByIdempotencyKey(input: {
    readonly organizationId: string;
    readonly endUserId: string;
    readonly idempotencyKey: string;
  }): Promise<SpeakingGradingJob | undefined> {
    return this.scoped(input.organizationId, (transaction) =>
      selectKeyedJob(transaction, input),
    );
  }

  async claim(
    input: Parameters<SpeakingGradingJobRepositoryPort['claim']>[0],
  ): Promise<SpeakingGradingJobWithOrganizationClass | undefined> {
    return this.run(async () => {
      const rows = await this.client.$queryRawUnsafe<
        readonly SpeakingGradingJobClassifiedRow[]
      >(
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
        input.jobId,
        input.now,
        input.expireBefore,
        SPEAKING_GRADING_JOB_EXPIRED.code,
        SPEAKING_GRADING_JOB_EXPIRED.message,
        SPEAKING_GRADING_JOB_EXPIRED.retryable,
        input.leaseExpiresAt,
      );
      return rows[0] === undefined ? undefined : requiredClassifiedJob(rows[0]);
    });
  }

  async returnToQueue(jobId: string): Promise<boolean> {
    return this.run(async () => {
      const rows = await this.client.$queryRawUnsafe<
        readonly { readonly jobId: string }[]
      >(
        `UPDATE speaking_grading_jobs SET status = 'queued', lease_expires_at = NULL WHERE job_id = $1 AND status = 'running' AND dispatch_started_at IS NULL RETURNING job_id AS "jobId"`,
        jobId,
      );
      return rows.length === 1;
    });
  }

  async markDispatchStarted(jobId: string, now: Date): Promise<boolean> {
    return this.run(async () => {
      const rows = await this.client.$queryRawUnsafe<
        readonly { readonly jobId: string }[]
      >(
        `UPDATE speaking_grading_jobs SET dispatch_started_at = $2 WHERE job_id = $1 AND status = 'running' AND dispatch_started_at IS NULL RETURNING job_id AS "jobId"`,
        jobId,
        now,
      );
      return rows.length === 1;
    });
  }

  async succeed(input: {
    readonly jobId: string;
    readonly result: SpeakingGradingJob['result'];
    readonly completedAt: Date;
  }): Promise<boolean> {
    const result = input.result;
    if (result === undefined) return false;
    return this.run(async () => {
      const rows = await this.client.$queryRawUnsafe<
        readonly { readonly jobId: string }[]
      >(
        `WITH settled AS (
           UPDATE speaking_grading_jobs
           SET status = 'succeeded', result = $2::jsonb, completed_at = $3, lease_expires_at = NULL
           WHERE job_id = $1 AND status = 'running'
           RETURNING job_id, organization_id, environment, end_user_id, part_result_id
         ), ownership AS (
           INSERT INTO speaking_v2_result_ownership
             (organization_id, environment, end_user_id, kind, id)
           SELECT organization_id, environment, end_user_id, 'response', $4 FROM settled
           UNION ALL
           SELECT organization_id, environment, end_user_id, 'part', part_result_id
           FROM settled WHERE part_result_id IS NOT NULL
           ON CONFLICT DO NOTHING
         )
         SELECT job_id AS "jobId" FROM settled`,
        input.jobId,
        JSON.stringify(result),
        input.completedAt,
        result.meta.response_id,
      );
      return rows.length === 1;
    });
  }

  async releaseQuotaReservation(jobId: string): Promise<boolean> {
    return this.run(async () => {
      const rows = await this.client.$queryRawUnsafe<
        readonly { readonly jobId: string }[]
      >(
        `UPDATE speaking_grading_jobs SET quota_reservation_active = false WHERE job_id = $1 AND status = 'succeeded' AND quota_reservation_active = true RETURNING job_id AS "jobId"`,
        jobId,
      );
      return rows.length === 1;
    });
  }

  async settleQuotaReservation(
    input: Parameters<typeof settleQuotaReservationRow>[1],
  ): Promise<void> {
    return this.scoped(input.organizationId, (transaction) =>
      settleQuotaReservationRow(transaction, input),
    );
  }

  async fail(input: {
    readonly jobId: string;
    readonly error: SpeakingGradingJobError;
    readonly completedAt: Date;
    readonly onlyBeforeDispatch?: true;
  }): Promise<boolean> {
    return this.run(async () => {
      const rows = await this.client.$queryRawUnsafe<
        readonly { readonly jobId: string }[]
      >(
        `UPDATE speaking_grading_jobs SET status = 'failed', result = NULL, quota_reservation_active = false, completed_at = $2, lease_expires_at = NULL, error_code = $3, error_message = $4, error_retryable = $5
         WHERE job_id = $1 AND status IN ('queued', 'running')
           AND (NOT $6::boolean OR dispatch_started_at IS NULL)
         RETURNING job_id AS "jobId"`,
        input.jobId,
        input.completedAt,
        input.error.code,
        input.error.message,
        input.error.retryable,
        input.onlyBeforeDispatch ?? false,
      );
      return rows.length === 1;
    });
  }

  async countInFlight(input: InFlightCountInput): Promise<number> {
    return this.scoped(input.organizationId, (transaction) =>
      countInFlight(transaction, input),
    );
  }

  oldestQueuedCreatedAt(): ReturnType<typeof selectOldestQueuedCreatedAt> {
    return this.run(() => selectOldestQueuedCreatedAt(this.client));
  }

  async listStaleQueued(input: {
    readonly createdBefore: Date;
    readonly limit: number;
  }): Promise<
    readonly {
      readonly jobId: string;
      readonly environment: SpeakingAudioEnvironment;
    }[]
  > {
    return this.run(async () => {
      const rows = await this.client.$queryRawUnsafe<
        readonly { readonly jobId: string; readonly environment: string }[]
      >(
        `SELECT job_id AS "jobId", environment FROM speaking_grading_jobs WHERE status = 'queued' AND created_at < $1 ORDER BY created_at ASC LIMIT $2`,
        input.createdBefore,
        input.limit,
      );
      return rows.map(mapIdEnvironment);
    });
  }

  async releaseExpiredLeases(now: Date): Promise<
    readonly {
      readonly jobId: string;
      readonly environment: SpeakingAudioEnvironment;
    }[]
  > {
    return this.run(async () => {
      const rows = await this.client.$queryRawUnsafe<
        readonly { readonly jobId: string; readonly environment: string }[]
      >(
        `UPDATE speaking_grading_jobs SET status = 'queued', lease_expires_at = NULL WHERE status = 'running' AND dispatch_started_at IS NULL AND lease_expires_at <= $1 RETURNING job_id AS "jobId", environment`,
        now,
      );
      return rows.map(mapIdEnvironment);
    });
  }

  async interruptStaleDispatches(input: {
    readonly startedBefore: Date;
    readonly error: SpeakingGradingJobError;
    readonly completedAt: Date;
  }): Promise<readonly SpeakingGradingJob[]> {
    return this.run(async () => {
      const rows = await this.client.$queryRawUnsafe<
        readonly SpeakingGradingJobRow[]
      >(
        `UPDATE speaking_grading_jobs SET status = 'failed', result = NULL, quota_reservation_active = false, completed_at = $2, lease_expires_at = NULL, error_code = $3, error_message = $4, error_retryable = $5 WHERE status = 'running' AND dispatch_started_at < $1 RETURNING ${jobColumns()}`,
        input.startedBefore,
        input.completedAt,
        input.error.code,
        input.error.message,
        input.error.retryable,
      );
      return rows.map(requiredJob);
    });
  }

  async expireQueued(input: {
    readonly createdBefore: Date;
    readonly error: SpeakingGradingJobError;
    readonly completedAt: Date;
  }): Promise<readonly SpeakingGradingJobWithOrganizationClass[]> {
    return this.run(async () => {
      const rows = await this.client.$queryRawUnsafe<
        readonly SpeakingGradingJobClassifiedRow[]
      >(
        `WITH expired AS (
           UPDATE speaking_grading_jobs
           SET status = 'failed', result = NULL, quota_reservation_active = false,
               completed_at = $2, lease_expires_at = NULL, error_code = $3,
               error_message = $4, error_retryable = $5
           WHERE status = 'queued' AND created_at < $1
           RETURNING ${jobColumns()}
         )
         SELECT expired.*,
                organizations.created_by_user_account_id IS NOT NULL AS "selfServeOrganization"
         FROM expired
         LEFT JOIN organizations ON organizations.id = expired."organizationId"`,
        input.createdBefore,
        input.completedAt,
        input.error.code,
        input.error.message,
        input.error.retryable,
      );
      return rows.map(requiredClassifiedJob);
    });
  }

  async releaseSettledQuotaReservations(
    completedBefore: Date,
  ): Promise<number> {
    return this.run(async () => {
      const rows = await this.client.$queryRawUnsafe<
        readonly { readonly jobId: string }[]
      >(
        `UPDATE speaking_grading_jobs SET quota_reservation_active = false WHERE status = 'succeeded' AND quota_reservation_active = true AND completed_at < $1 RETURNING job_id AS "jobId"`,
        completedBefore,
      );
      return rows.length;
    });
  }

  async deleteCreatedBefore(createdBefore: Date): Promise<number> {
    return this.run(async () => {
      const rows = await this.client.$queryRawUnsafe<
        readonly { readonly jobId: string }[]
      >(
        `DELETE FROM speaking_grading_jobs WHERE created_at < $1 RETURNING job_id AS "jobId"`,
        createdBefore,
      );
      return rows.length;
    });
  }

  private async run<T>(operation: () => Promise<T>): Promise<T> {
    try {
      return await operation();
    } catch (error) {
      throwStoreUnavailable(error);
    }
  }
}
