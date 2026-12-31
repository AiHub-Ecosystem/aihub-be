import type { AihubEnvironment } from '@/common/request-context/aihub-environment';
import type { ReleaseSandboxDispatchReservationsPort } from '@/modules/gateway/public/sandbox-dispatch-budget';
import type { StoredMeteringEvidence } from '@/modules/metering/public/metering-finalizer';
import type { QuotaCounterPort } from '@/modules/metering/public/quota-counter';
import {
  type PrismaClient,
  type PrismaTransactionClient,
  organizationTransaction,
  queryRawRows,
} from '@/modules/persistence/persistence.module';

import type { ErasureSubject } from '@/modules/privacy/public/erasure-subject';
import type { SpeakingAudioEnvironment } from '@/modules/speaking/audio/domain/speaking-audio-asset';
import type {
  NewSpeakingGradingJob,
  SpeakingGradingJob,
  SpeakingGradingJobError,
  SpeakingGradingJobKeyedLookup,
  SpeakingGradingJobOwner,
} from '@/modules/speaking/grading-jobs/application/speaking-grading-job';
import { SPEAKING_GRADING_JOB_POLICY } from '@/modules/speaking/grading-jobs/application/speaking-grading-job.policy';
import type {
  SpeakingGradingJobCreationOutcome,
  SpeakingGradingJobRepositoryPort,
  SpeakingGradingJobWithOrganizationClass,
} from '@/modules/speaking/grading-jobs/application/speaking-grading-job.port';

import {
  type InFlightCountInput,
  SPEAKING_GRADING_JOB_CLASSIFIED_ROW_CODECS,
  SPEAKING_GRADING_JOB_ROW_CODECS,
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
} from '@/modules/speaking/grading-jobs/infrastructure/postgres/speaking-grading-job-row';

import { createSpeakingJobWithAdmission } from '@/modules/speaking/grading-jobs/infrastructure/postgres/create-speaking-job-with-admission';
import { insertSpeakingGradingJob } from '@/modules/speaking/grading-jobs/infrastructure/postgres/insert-speaking-grading-job';
import { jobColumns } from '@/modules/speaking/grading-jobs/infrastructure/postgres/speaking-grading-job-columns';
import { throwStoreUnavailable } from '@/modules/speaking/grading-jobs/infrastructure/postgres/speaking-grading-job-store-errors';
import {
  claimNextSpeakingGradingJob,
  claimSpeakingGradingJob,
} from '@/modules/speaking/grading-jobs/infrastructure/postgres/speaking-grading-job-worker-claims';

export class PostgresSpeakingGradingJobRepository
  implements SpeakingGradingJobRepositoryPort
{
  constructor(
    private readonly client: PrismaClient,
    private readonly releaseSandboxDispatchReservations: ReleaseSandboxDispatchReservationsPort,
    private readonly quotaCounter: Pick<QuotaCounterPort, 'read'>,
  ) {}

  /** Request-serving access declares its Organization before any statement. */
  private async scoped<T>(
    organizationId: string,
    callback: (transaction: PrismaTransactionClient) => Promise<T>,
  ): Promise<T> {
    return this.run(async () =>
      organizationTransaction(this.client, organizationId, callback),
    );
  }

  async create(job: NewSpeakingGradingJob): Promise<void> {
    await this.scoped(job.organizationId, async (transaction) =>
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
      const rows = await queryRawRows<SpeakingGradingJobRow>(
        transaction,
        `SELECT ${jobColumns()} FROM speaking_grading_jobs WHERE job_id = $1 AND organization_id = $2 AND end_user_id = $3 AND environment = $4`,
        [jobId, owner.organizationId, owner.endUserId, owner.environment],
        SPEAKING_GRADING_JOB_ROW_CODECS,
      );
      return mapJob(rows[0]);
    });
  }

  async eraseByEndUser(input: ErasureSubject, limit: number): Promise<number> {
    return this.scoped(input.organizationId, async (transaction) => {
      // DELETE and the dispatch mark lock the same row, so this sees which won.
      const erased = await queryRawRows<{
        readonly refundableJobId: string | null;
      }>(
        transaction,
        `WITH candidates AS (
           SELECT job_id FROM speaking_grading_jobs
           WHERE organization_id = $1 AND end_user_id = $2
           ORDER BY created_at, job_id
           LIMIT $3
         )
         DELETE FROM speaking_grading_jobs AS target
         USING candidates
         WHERE target.job_id = candidates.job_id
         RETURNING CASE WHEN target.environment = 'sandbox' AND target.dispatch_started_at IS NULL
           THEN target.job_id END AS "refundableJobId"`,
        [input.organizationId, input.endUserId, limit],
        { refundableJobId: 'pg/text@1' },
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

  async findByIdempotencyKey(
    input: SpeakingGradingJobKeyedLookup,
  ): Promise<SpeakingGradingJob | undefined> {
    return this.scoped(input.organizationId, async (transaction) =>
      selectKeyedJob(transaction, input),
    );
  }

  async countByEndUser(input: ErasureSubject): Promise<number> {
    return this.scoped(input.organizationId, async (transaction) =>
      transaction.orm.public.SpeakingGradingJob.where({
        organizationId: input.organizationId,
        endUserId: input.endUserId,
      })
        .aggregate((aggregate) => ({ count: aggregate.count() }))
        .then(({ count }) => count),
    );
  }

  async countLiveByEndUser(input: ErasureSubject): Promise<number> {
    return this.scoped(input.organizationId, async (transaction) => {
      const [row] = await queryRawRows<{ readonly count: bigint }>(
        transaction,
        `SELECT count(*) AS count FROM speaking_grading_jobs
         WHERE organization_id = $1 AND end_user_id = $2
           AND (status IN ('queued', 'running')
             OR completed_at > now() - $3 * INTERVAL '1 millisecond')`,
        [
          input.organizationId,
          input.endUserId,
          SPEAKING_GRADING_JOB_POLICY.quotaReservationReleaseAfterMs,
        ],
        { count: 'pg/int8@1' },
      );
      return Number(row?.count ?? 0);
    });
  }

  async claim(
    input: Parameters<SpeakingGradingJobRepositoryPort['claim']>[0],
  ): Promise<SpeakingGradingJobWithOrganizationClass | undefined> {
    return this.run(async () => claimSpeakingGradingJob(this.client, input));
  }

  async claimNext(
    input: Parameters<SpeakingGradingJobRepositoryPort['claimNext']>[0],
  ): Promise<SpeakingGradingJobWithOrganizationClass | undefined> {
    return this.run(async () =>
      claimNextSpeakingGradingJob(this.client, input),
    );
  }

  async returnToQueue(jobId: string): Promise<boolean> {
    return this.run(async () => {
      const rows = await queryRawRows<{ readonly jobId: string }>(
        this.client,
        `UPDATE speaking_grading_jobs SET status = 'queued', lease_expires_at = NULL WHERE job_id = $1 AND status = 'running' AND dispatch_started_at IS NULL RETURNING job_id AS "jobId"`,
        [jobId],
        { jobId: 'pg/text@1' },
      );
      return rows.length === 1;
    });
  }

  async markDispatchStarted(jobId: string, now: Date): Promise<boolean> {
    return this.run(async () => {
      const rows = await queryRawRows<{ readonly jobId: string }>(
        this.client,
        `UPDATE speaking_grading_jobs SET dispatch_started_at = $2 WHERE job_id = $1 AND status = 'running' AND dispatch_started_at IS NULL RETURNING job_id AS "jobId"`,
        [jobId, now],
        { jobId: 'pg/text@1' },
      );
      return rows.length === 1;
    });
  }

  async succeed(input: {
    readonly jobId: string;
    readonly result: SpeakingGradingJob['result'];
    readonly completedAt: Date;
    readonly meteringEvidence: StoredMeteringEvidence;
  }): Promise<boolean> {
    const result = input.result;
    if (result === undefined) return false;
    return this.run(async () => {
      const rows = await queryRawRows<{ readonly jobId: string }>(
        this.client,
        `WITH settled AS (
           UPDATE speaking_grading_jobs
           SET status = 'succeeded', result = $2::jsonb, metering_evidence = $5::jsonb, completed_at = $3, lease_expires_at = NULL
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
        [
          input.jobId,
          JSON.stringify(result),
          input.completedAt,
          result.meta.response_id,
          JSON.stringify(input.meteringEvidence),
        ],
        { jobId: 'pg/text@1' },
      );
      return rows.length === 1;
    });
  }

  async recordLateMeteringEvidence(input: {
    readonly jobId: string;
    readonly meteringEvidence: StoredMeteringEvidence;
  }): Promise<boolean> {
    return this.run(async () => {
      // completed_at moves to the evidence time: recovery eligibility and
      // the one-hour gauge reason then measure from when the evidence was
      // stored, not from when the sweep ended the job (#510 review).
      const rows = await queryRawRows<{ readonly jobId: string }>(
        this.client,
        `UPDATE speaking_grading_jobs SET metering_evidence = $2::jsonb, completed_at = now()
         WHERE job_id = $1 AND status = 'failed' AND metering_evidence IS NULL
         RETURNING job_id AS "jobId"`,
        [input.jobId, JSON.stringify(input.meteringEvidence)],
        { jobId: 'pg/text@1' },
      );
      return rows.length === 1;
    });
  }

  async releaseQuotaReservation(jobId: string): Promise<boolean> {
    return this.run(async () => {
      const rows = await queryRawRows<{ readonly jobId: string }>(
        this.client,
        `UPDATE speaking_grading_jobs SET quota_reservation_active = false WHERE job_id = $1 AND status = 'succeeded' AND quota_reservation_active = true RETURNING job_id AS "jobId"`,
        [jobId],
        { jobId: 'pg/text@1' },
      );
      return rows.length === 1;
    });
  }

  async settleQuotaReservation(
    input: Parameters<typeof settleQuotaReservationRow>[1],
  ): Promise<void> {
    return this.scoped(input.organizationId, async (transaction) =>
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
      const rows = await queryRawRows<{ readonly jobId: string }>(
        this.client,
        `UPDATE speaking_grading_jobs SET status = 'failed', result = NULL, quota_reservation_active = false, completed_at = $2, lease_expires_at = NULL, error_code = $3, error_message = $4, error_retryable = $5
         WHERE job_id = $1 AND status IN ('queued', 'running')
           AND (NOT $6::boolean OR dispatch_started_at IS NULL)
         RETURNING job_id AS "jobId"`,
        [
          input.jobId,
          input.completedAt,
          input.error.code,
          input.error.message,
          input.error.retryable,
          input.onlyBeforeDispatch ?? false,
        ],
        { jobId: 'pg/text@1' },
      );
      return rows.length === 1;
    });
  }

  async countInFlight(input: InFlightCountInput): Promise<number> {
    return this.scoped(input.organizationId, async (transaction) =>
      countInFlight(transaction, input),
    );
  }

  async oldestQueuedCreatedAt(): ReturnType<
    typeof selectOldestQueuedCreatedAt
  > {
    return this.run(async () => selectOldestQueuedCreatedAt(this.client));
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
      const rows = await queryRawRows<{
        readonly jobId: string;
        readonly environment: AihubEnvironment;
      }>(
        this.client,
        `SELECT job_id AS "jobId", environment FROM speaking_grading_jobs WHERE status = 'queued' AND created_at < $1 ORDER BY created_at ASC LIMIT $2`,
        [input.createdBefore, input.limit],
        { jobId: 'pg/text@1', environment: 'pg/text@1' },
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
      const rows = await queryRawRows<{
        readonly jobId: string;
        readonly environment: AihubEnvironment;
      }>(
        this.client,
        `UPDATE speaking_grading_jobs SET status = 'queued', lease_expires_at = NULL WHERE status = 'running' AND dispatch_started_at IS NULL AND lease_expires_at <= $1 RETURNING job_id AS "jobId", environment`,
        [now],
        { jobId: 'pg/text@1', environment: 'pg/text@1' },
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
      const rows = await queryRawRows<SpeakingGradingJobRow>(
        this.client,
        `UPDATE speaking_grading_jobs SET status = 'failed', result = NULL, quota_reservation_active = false, completed_at = $2, lease_expires_at = NULL, error_code = $3, error_message = $4, error_retryable = $5 WHERE status = 'running' AND dispatch_started_at < $1 RETURNING ${jobColumns()}`,
        [
          input.startedBefore,
          input.completedAt,
          input.error.code,
          input.error.message,
          input.error.retryable,
        ],
        SPEAKING_GRADING_JOB_ROW_CODECS,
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
      const rows = await queryRawRows<SpeakingGradingJobClassifiedRow>(
        this.client,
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
        [
          input.createdBefore,
          input.completedAt,
          input.error.code,
          input.error.message,
          input.error.retryable,
        ],
        // @ts-expect-error This row includes a computed Organization projection.
        SPEAKING_GRADING_JOB_CLASSIFIED_ROW_CODECS,
      );
      return rows.map(requiredClassifiedJob);
    });
  }

  async releaseSettledQuotaReservations(
    completedBefore: Date,
  ): Promise<number> {
    return this.run(async () => {
      const rows = await queryRawRows<{ readonly jobId: string }>(
        this.client,
        `UPDATE speaking_grading_jobs SET quota_reservation_active = false WHERE status = 'succeeded' AND quota_reservation_active = true AND completed_at < $1 RETURNING job_id AS "jobId"`,
        [completedBefore],
        { jobId: 'pg/text@1' },
      );
      return rows.length;
    });
  }

  async deleteCreatedBefore(createdBefore: Date): Promise<number> {
    return this.run(async () => {
      const rows = await queryRawRows<{ readonly jobId: string }>(
        this.client,
        `DELETE FROM speaking_grading_jobs WHERE created_at < $1 RETURNING job_id AS "jobId"`,
        [createdBefore],
        { jobId: 'pg/text@1' },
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
