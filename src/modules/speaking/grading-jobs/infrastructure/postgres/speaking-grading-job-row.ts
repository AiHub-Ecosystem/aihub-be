import { AppError, internalError } from '@/common/errors/app-error';
import { findPostgresErrorLink } from '@/common/postgres/postgres-error-chain';
import {
  AIHUB_ENVIRONMENT,
  type AihubEnvironment,
} from '@/common/request-context/aihub-environment';
import { SpeakingV2QuestionResultSchema } from '@/contracts/speaking/v2/question-result';
import type { SpeakingV2TestType } from '@/contracts/speaking/v2/response.shared';
import {
  SPEAKING_GRADING_JOB_CREATE_OPERATION,
  createIdempotencyFingerprint,
} from '@/modules/idempotency/public/idempotency-operation';
import type { MeteringStatus } from '@/modules/metering/public/metering-finalizer';
import {
  type PrismaClient,
  type PrismaTransactionClient,
  type RawRowCodecs,
  executeRaw,
  queryRawRows,
} from '@/modules/persistence/persistence.module';

import type { SpeakingAudioEnvironment } from '@/modules/speaking/audio/domain/speaking-audio-asset';
import type {
  SpeakingGradingJob,
  SpeakingGradingJobError,
  SpeakingGradingJobKeyedLookup,
  SpeakingGradingJobStatus,
} from '@/modules/speaking/grading-jobs/application/speaking-grading-job';
import { speakingGradingJobOrganizationClass } from '@/modules/speaking/grading-jobs/application/speaking-grading-job.policy';
import type { SpeakingGradingJobWithOrganizationClass } from '@/modules/speaking/grading-jobs/application/speaking-grading-job.port';
import { type Static, Type } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';

import { jobColumns } from '@/modules/speaking/grading-jobs/infrastructure/postgres/speaking-grading-job-columns';

export const SPEAKING_GRADING_JOB_ROW_CODECS: RawRowCodecs = {
  jobId: 'pg/text@1',
  organizationId: 'pg/text@1',
  endUserId: 'pg/text@1',
  environment: 'pg/text@1',
  identityMode: 'pg/text@1',
  apiKeyId: 'pg/text@1',
  maxConcurrent: 'pg/int4@1',
  quotaTracked: 'pg/bool@1',
  quotaUnverified: 'pg/bool@1',
  audioAssetId: 'pg/text@1',
  part: 'pg/int4@1',
  questionId: 'pg/text@1',
  promptText: { codecId: 'pg/text@1', nullable: true },
  testType: { codecId: 'pg/text@1', nullable: true },
  testCode: { codecId: 'pg/text@1', nullable: true },
  partResultId: { codecId: 'pg/text@1', nullable: true },
  idempotencyKey: { codecId: 'pg/text@1', nullable: true },
  idempotencyFingerprint: { codecId: 'pg/text@1', nullable: true },
  status: 'pg/text@1',
  leaseExpiresAt: { codecId: 'pg/timestamptz-date@1', nullable: true },
  dispatchStartedAt: { codecId: 'pg/timestamptz-date@1', nullable: true },
  result: { codecId: 'pg/jsonb@1', nullable: true },
  errorCode: { codecId: 'pg/text@1', nullable: true },
  errorMessage: { codecId: 'pg/text@1', nullable: true },
  errorRetryable: { codecId: 'pg/bool@1', nullable: true },
  createdAt: 'pg/timestamptz-date@1',
  completedAt: { codecId: 'pg/timestamptz-date@1', nullable: true },
};
export const SPEAKING_GRADING_JOB_CLASSIFIED_ROW_CODECS = {
  ...SPEAKING_GRADING_JOB_ROW_CODECS,
  selfServeOrganization: 'pg/bool@1',
  // @ts-expect-error Computed Organization columns are outside the job contract.
} satisfies RawRowCodecs;

export const SPEAKING_GRADING_QUOTA_LOCK_SQL =
  'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))';

export async function selectOldestQueuedCreatedAt(
  client: PrismaClient,
): Promise<Readonly<Record<SpeakingAudioEnvironment, Date | undefined>>> {
  const rows = await queryRawRows<{
    readonly environment: SpeakingAudioEnvironment;
    readonly createdAt: Date;
  }>(
    client,
    `SELECT environment, min(created_at) AS "createdAt"
    FROM speaking_grading_jobs
    WHERE status = 'queued'
    GROUP BY environment`,
    [],
    {
      environment: 'pg/text@1',
      createdAt: 'pg/timestamptz-date@1',
    },
  );
  return {
    production: rows.find(
      (row) => row.environment === AIHUB_ENVIRONMENT.production,
    )?.createdAt,
    sandbox: rows.find((row) => row.environment === AIHUB_ENVIRONMENT.sandbox)
      ?.createdAt,
  };
}

const StoredSpeakingV2QuestionResultSchema = Type.Object(
  {
    ...SpeakingV2QuestionResultSchema.properties,
    error_priority: Type.Optional(
      SpeakingV2QuestionResultSchema.properties.error_priority,
    ),
  },
  { additionalProperties: false },
);
type StoredSpeakingV2QuestionResult = Static<
  typeof StoredSpeakingV2QuestionResultSchema
>;

export interface SpeakingGradingJobRow {
  readonly jobId: string;
  readonly organizationId: string;
  readonly endUserId: string;
  readonly environment: AihubEnvironment;
  readonly identityMode: string;
  readonly apiKeyId: string;
  readonly maxConcurrent: number;
  readonly quotaTracked: boolean;
  readonly quotaUnverified: boolean;
  readonly audioAssetId: string;
  readonly part: number;
  readonly questionId: string;
  readonly promptText: string | null;
  readonly testType: string | null;
  readonly testCode: string | null;
  readonly partResultId: string | null;
  readonly idempotencyKey: string | null;
  readonly idempotencyFingerprint?: string | null;
  readonly status: string;
  readonly leaseExpiresAt: Date | null;
  readonly dispatchStartedAt: Date | null;
  readonly result: StoredSpeakingV2QuestionResult | null;
  readonly errorCode: string | null;
  readonly errorMessage: string | null;
  readonly errorRetryable: boolean | null;
  readonly createdAt: Date;
  readonly completedAt: Date | null;
}

export interface SpeakingGradingJobClassifiedRow extends SpeakingGradingJobRow {
  readonly selfServeOrganization: boolean;
}

export interface InFlightCountInput {
  readonly organizationId: string;
  readonly environment: SpeakingAudioEnvironment;
}

/**
 * Counts every active quota reservation regardless of `created_at`: a job
 * submitted just before a UTC month boundary is metered in the month it
 * dispatches, so its reservation must still count after the boundary. Active
 * reservations are short-lived (queue expiry, dispatch interrupt, settlement
 * sweep), so the unbounded range stays small.
 *
 * A job the meter has already counted is excluded even while its reservation
 * stays active (#1950): the meter increments the live counter before it
 * writes the record, so counting both would charge one request twice and a
 * caller could be refused `QUOTA_EXCEEDED` with quota left. A billable record
 * is the condition the finalizer uses to attempt that increment; an increment
 * that throws is already fail-open there (ADR-0018), so this count takes the
 * record at its word rather than second-guessing the counter. Releasing the
 * reservation stays a separate, later step, so a release that failed no longer
 * pins the count for the sweep's two-minute grace window either. A handoff that
 * never wrote a record still counts until the sweep releases it.
 */
export async function countInFlight(
  client: PrismaClient | PrismaTransactionClient,
  input: InFlightCountInput,
): Promise<number> {
  const rows = await queryRawRows<{ readonly count: bigint }>(
    client,
    `SELECT count(*) AS count FROM speaking_grading_jobs j
     WHERE j.organization_id = $1 AND j.environment = $2
       AND j.status IN ('queued', 'running', 'succeeded')
       AND j.quota_reservation_active = true
       AND NOT EXISTS (
         SELECT 1 FROM usage_records u
         WHERE u.request_id = j.job_id AND u.billable_requests = 1
       )`,
    [input.organizationId, input.environment],
    { count: 'pg/int8@1' },
  );
  return Number(rows[0]?.count ?? 0n);
}

export async function settleQuotaReservation(
  transaction: PrismaTransactionClient,
  input: {
    readonly jobId: string;
    readonly organizationId: string;
    readonly settle: () => Promise<MeteringStatus | undefined>;
  },
): Promise<void> {
  // Admission and settlement share the Organization lock. Settlement holds
  // one connection while Metering writes on another; the runtime pool has
  // 44–75 connections, the bounded trade-off that closes the double-count gap.
  await executeRaw(transaction, SPEAKING_GRADING_QUOTA_LOCK_SQL, [
    `speaking-grading-quota:${input.organizationId}`,
  ]);
  // Release before the counter can move. If this update fails, the
  // transaction rolls back before Metering runs, so a successful increment
  // never coexists with an active reservation; that is the window AC4 names.
  await executeRaw(
    transaction,
    `UPDATE speaking_grading_jobs SET quota_reservation_active = false
     WHERE job_id = $1 AND organization_id = $2 AND environment = 'production'
       AND quota_tracked = true AND status = 'succeeded'
       AND quota_reservation_active = true`,
    [input.jobId, input.organizationId],
  );
  const status = await input.settle();
  if (status !== undefined && status !== 'quota_unverified') return;
  // Metering did not confirm the live counter: either its handoff was lost or
  // the counter was unreadable. Restore the reservation so the sweep keeps its
  // grace-window meaning. A `quota_unverified` usage row already counts as
  // durable usage, so this flag does not add to the in-flight count.
  await executeRaw(
    transaction,
    `UPDATE speaking_grading_jobs SET quota_reservation_active = true
     WHERE job_id = $1 AND organization_id = $2 AND status = 'succeeded'
       AND quota_reservation_active = false`,
    [input.jobId, input.organizationId],
  );
}

export async function selectKeyedJob(
  client: PrismaClient | PrismaTransactionClient,
  input: SpeakingGradingJobKeyedLookup & { readonly unexpiredSince?: Date },
): Promise<SpeakingGradingJob | undefined> {
  if (input.unexpiredSince === undefined) {
    const rows = await queryRawRows<SpeakingGradingJobRow>(
      client,
      `SELECT ${jobColumns()} FROM speaking_grading_jobs WHERE organization_id = $1 AND environment = $2 AND end_user_id = $3 AND idempotency_key = $4`,
      [
        input.organizationId,
        input.environment,
        input.endUserId,
        input.idempotencyKey,
      ],
      SPEAKING_GRADING_JOB_ROW_CODECS,
    );
    return mapJob(rows[0]);
  }
  const rows = await queryRawRows<SpeakingGradingJobRow>(
    client,
    `SELECT ${jobColumns()} FROM speaking_grading_jobs WHERE organization_id = $1 AND environment = $2 AND end_user_id = $3 AND idempotency_key = $4 AND created_at >= $5`,
    [
      input.organizationId,
      input.environment,
      input.endUserId,
      input.idempotencyKey,
      input.unexpiredSince,
    ],
    SPEAKING_GRADING_JOB_ROW_CODECS,
  );
  return mapJob(rows[0]);
}

export function requireMatchingKeyedJob(
  existing: SpeakingGradingJob | undefined,
  candidate: Pick<
    SpeakingGradingJob,
    | 'organizationId'
    | 'environment'
    | 'endUserId'
    | 'request'
    | 'audioAssetId'
    | 'idempotencyFingerprint'
  >,
): SpeakingGradingJob | undefined {
  if (existing === undefined) return undefined;
  if (fingerprintOf(existing) !== fingerprintOf(candidate)) {
    throw new AppError({
      code: 'IDEMPOTENCY_CONFLICT',
      message:
        'Speaking grading job idempotency key was reused with a different request',
      retryable: false,
    });
  }
  return existing;
}

function fingerprintOf(
  job: Pick<
    SpeakingGradingJob,
    | 'organizationId'
    | 'environment'
    | 'endUserId'
    | 'request'
    | 'audioAssetId'
    | 'idempotencyFingerprint'
  >,
): string {
  return (
    job.idempotencyFingerprint ??
    createIdempotencyFingerprint({
      organizationId: job.organizationId,
      operation: SPEAKING_GRADING_JOB_CREATE_OPERATION,
      environment: job.environment,
      actorId: job.endUserId,
      requestBody: {
        audio_asset_id: job.audioAssetId,
        part: job.request.part,
        question_id: job.request.questionId,
        ...(job.request.promptText === undefined
          ? {}
          : { prompt_text: job.request.promptText }),
        ...(job.request.testType === undefined
          ? {}
          : { test_type: job.request.testType }),
        ...(job.request.testCode === undefined
          ? {}
          : { test_code: job.request.testCode }),
        ...(job.request.partResultId === undefined
          ? {}
          : { part_result_id: job.request.partResultId }),
      },
    })
  );
}

export async function clearExpiredKeyedJobs(
  client: PrismaClient | PrismaTransactionClient,
  input: SpeakingGradingJobKeyedLookup & { readonly expiredBefore: Date },
): Promise<void> {
  await executeRaw(
    client,
    `UPDATE speaking_grading_jobs SET idempotency_key = NULL WHERE organization_id = $1 AND environment = $2 AND end_user_id = $3 AND idempotency_key = $4 AND created_at < $5`,
    [
      input.organizationId,
      input.environment,
      input.endUserId,
      input.idempotencyKey,
      input.expiredBefore,
    ],
  );
}

export function isKeyUniquenessViolation(error: unknown): boolean {
  return (
    findPostgresErrorLink(
      error,
      (link) =>
        link.code === '23505' &&
        typeof link.message === 'string' &&
        link.message.includes('speaking_grading_jobs_org_env_user_key_idx'),
    ) !== undefined
  );
}

function invalidStoredJob(): never {
  throw internalError('Speaking grading job store is invalid');
}

function requiredEnvironment(value: string): SpeakingAudioEnvironment {
  if (value !== 'production' && value !== 'sandbox') {
    return invalidStoredJob();
  }
  return value;
}

function requiredIdentityMode(
  value: string,
): SpeakingGradingJob['identityMode'] {
  if (value !== 'declared_id' && value !== 'signed_assertion') {
    return invalidStoredJob();
  }
  return value;
}

function requiredStatus(value: string): SpeakingGradingJobStatus {
  if (
    value !== 'queued' &&
    value !== 'running' &&
    value !== 'succeeded' &&
    value !== 'failed'
  ) {
    return invalidStoredJob();
  }
  return value;
}

export function mapJob(
  row: SpeakingGradingJobRow | undefined,
): SpeakingGradingJob | undefined {
  if (row === undefined) return undefined;
  if (!Number.isSafeInteger(row.maxConcurrent) || row.maxConcurrent < 1) {
    return invalidStoredJob();
  }

  let testType: SpeakingV2TestType | undefined;
  if (row.testType !== null) {
    if (row.testType !== 'practice' && row.testType !== 'full_test') {
      return invalidStoredJob();
    }
    testType = row.testType;
  }

  let result: SpeakingGradingJob['result'];
  if (row.result !== null) {
    if (!Value.Check(StoredSpeakingV2QuestionResultSchema, row.result)) {
      return invalidStoredJob();
    }
    const storedResult = Value.Parse(
      StoredSpeakingV2QuestionResultSchema,
      row.result,
    );
    result = {
      ...storedResult,
      error_priority: storedResult.error_priority ?? [],
    };
  }

  let error: SpeakingGradingJobError | undefined;
  const hasErrorField =
    row.errorCode !== null ||
    row.errorMessage !== null ||
    row.errorRetryable !== null;
  if (hasErrorField) {
    if (
      row.errorCode === null ||
      row.errorMessage === null ||
      row.errorRetryable === null
    ) {
      return invalidStoredJob();
    }
    error = {
      code: row.errorCode,
      message: row.errorMessage,
      retryable: row.errorRetryable,
    };
  }

  return {
    jobId: row.jobId,
    organizationId: row.organizationId,
    endUserId: row.endUserId,
    environment: requiredEnvironment(row.environment),
    identityMode: requiredIdentityMode(row.identityMode),
    apiKeyId: row.apiKeyId,
    maxConcurrent: row.maxConcurrent,
    quotaTracked: row.quotaTracked,
    quotaUnverified: row.quotaUnverified,
    ...(row.idempotencyKey === null
      ? {}
      : { idempotencyKey: row.idempotencyKey }),
    ...(row.idempotencyFingerprint == null
      ? {}
      : { idempotencyFingerprint: row.idempotencyFingerprint }),
    audioAssetId: row.audioAssetId,
    request: {
      part: row.part,
      questionId: row.questionId,
      ...(row.promptText === null ? {} : { promptText: row.promptText }),
      ...(testType === undefined ? {} : { testType }),
      ...(row.testCode === null ? {} : { testCode: row.testCode }),
      ...(row.partResultId === null ? {} : { partResultId: row.partResultId }),
    },
    status: requiredStatus(row.status),
    createdAt: row.createdAt,
    ...(row.leaseExpiresAt === null
      ? {}
      : { leaseExpiresAt: row.leaseExpiresAt }),
    ...(row.dispatchStartedAt === null
      ? {}
      : { dispatchStartedAt: row.dispatchStartedAt }),
    ...(row.completedAt === null ? {} : { completedAt: row.completedAt }),
    ...(result === undefined ? {} : { result }),
    ...(error === undefined ? {} : { error }),
  };
}

export function requiredJob(row: SpeakingGradingJobRow): SpeakingGradingJob {
  const job = mapJob(row);
  if (job === undefined) return invalidStoredJob();
  return job;
}

export function requiredClassifiedJob(
  row: SpeakingGradingJobClassifiedRow,
): SpeakingGradingJobWithOrganizationClass {
  const job = requiredJob(row);
  return {
    ...job,
    organizationClass: speakingGradingJobOrganizationClass(
      job.environment,
      row.selfServeOrganization,
    ),
  };
}

export function mapIdEnvironment(row: {
  readonly jobId: string;
  readonly environment: AihubEnvironment;
}): { readonly jobId: string; readonly environment: SpeakingAudioEnvironment } {
  return {
    jobId: row.jobId,
    environment: requiredEnvironment(row.environment),
  };
}
