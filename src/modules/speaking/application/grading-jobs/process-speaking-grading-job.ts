import { randomUUID } from 'node:crypto';

import { AppError, internalError } from '@/common/errors/app-error';
import type { SpeakingAudio } from '@/contracts/speaking/grading';
import type { SpeakingV2QuestionResult } from '@/contracts/speaking/v2/question-result';
import type { ConcurrencyLimiterPort } from '@/modules/gateway/application/concurrency-limiter.port';
import type { GradingOrchestratorPort } from '@/modules/gateway/application/graded-request/grading-orchestrator.port';
import {
  type OperationSuspensionPort,
  OperationSuspensionRefusalError,
  type OperationSuspensionRefusalRecorder,
  requireOperationEnabled,
} from '@/modules/gateway/public/graded-pipeline';
import type { SandboxDispatchBudgetPort } from '@/modules/gateway/public/sandbox-dispatch-budget';
import type { MeteringFinalizerPort } from '@/modules/metering/application/usage-recording/metering-finalizer.port';
import type { MeteringTelemetryPort } from '@/modules/metering/application/usage-recording/metering-telemetry.port';
import type {
  MeteringFinalizeInput,
  MeteringStatus,
} from '@/modules/metering/public/metering-finalizer';
import type {
  SpeakingAudioAssetStoragePort,
  SpeakingAudioUploadRepositoryPort,
} from '@/modules/speaking/application/audio/speaking-audio-upload.port';
import type { SpeakingAudioEnvironment } from '@/modules/speaking/domain/speaking-audio-asset';
import {
  SPEAKING_GRADING_JOB_ERRORS,
  type SpeakingGradingJob,
  type SpeakingGradingJobError,
} from './speaking-grading-job';
import {
  SpeakingAudioAssetExpiredError,
  SpeakingDispatchOwnershipLostError,
  jobError,
  meteringOutcome,
} from './speaking-grading-job-errors';
import {
  recordSpeakingGradingJobDuration,
  recordSpeakingGradingJobExpired,
  recordSpeakingGradingJobPermitRefusal,
  recordSpeakingGradingJobQueueWait,
} from './speaking-grading-job-metric-recorder';
import { SPEAKING_GRADING_JOB_POLICY } from './speaking-grading-job.policy';
import {
  type RecordSpeakingGradingJobOutcome,
  type SpeakingGradingJobMetricsPort,
  type SpeakingGradingJobQueuePort,
  type SpeakingGradingJobRepositoryPort,
  observeSpeakingGradingJobOutcome,
} from './speaking-grading-job.port';

const QUESTION_GRADING = 'speaking.v2.question-grading' as const;
const OPERATION_ALWAYS_ENABLED: OperationSuspensionPort = {
  isSuspended: async () => false,
};
const IGNORE_SUSPENSION_REFUSAL: OperationSuspensionRefusalRecorder = () => {};
const AUDIO_ASSET_EXPIRED: SpeakingGradingJobError = {
  code: 'AUDIO_ASSET_EXPIRED',
  message: 'Speaking audio asset has expired',
  retryable: SPEAKING_GRADING_JOB_ERRORS.AUDIO_ASSET_EXPIRED.retryable,
};

type SpeakingJobFinalizeInput = Partial<MeteringFinalizeInput> &
  Required<
    Pick<MeteringFinalizeInput, 'outcome' | 'httpStatus' | 'modelCalled'>
  >;

export interface ProcessSpeakingGradingJobDependencies {
  readonly repository: Pick<
    SpeakingGradingJobRepositoryPort,
    | 'claim'
    | 'returnToQueue'
    | 'markDispatchStarted'
    | 'findOwned'
    | 'succeed'
    | 'releaseQuotaReservation'
    | 'settleQuotaReservation'
    | 'fail'
  >;
  readonly queue: Pick<SpeakingGradingJobQueuePort, 'enqueue'>;
  readonly audioRepository: Pick<
    SpeakingAudioUploadRepositoryPort,
    'findUpload'
  >;
  readonly audioStorage: Pick<SpeakingAudioAssetStoragePort, 'readObject'>;
  readonly concurrencyLimiter: ConcurrencyLimiterPort;
  readonly orchestrator: GradingOrchestratorPort;
  readonly finalizer: MeteringFinalizerPort;
  readonly meteringTelemetry: Pick<
    MeteringTelemetryPort,
    'recordWorkerDispatch'
  >;
  readonly recordOutcome: RecordSpeakingGradingJobOutcome;
  readonly recordMetrics?: SpeakingGradingJobMetricsPort;
  readonly sandboxBudget: Pick<SandboxDispatchBudgetPort, 'release'>;
  readonly operationSuspension?: OperationSuspensionPort;
  readonly recordSuspensionRefusal?: OperationSuspensionRefusalRecorder;
  readonly now?: () => Date;
}

/** Claims once, holds the Organization permit through dispatch and settlement, and never retries a marked call. */
export class ProcessSpeakingGradingJob {
  private readonly now: () => Date;

  constructor(
    private readonly dependencies: ProcessSpeakingGradingJobDependencies,
  ) {
    this.now = dependencies.now ?? (() => new Date());
  }

  async execute(input: {
    readonly jobId: string;
    readonly environment: SpeakingAudioEnvironment;
  }): Promise<void> {
    const now = this.now();
    const job = await this.dependencies.repository.claim({
      jobId: input.jobId,
      now,
      leaseExpiresAt: new Date(
        now.getTime() + SPEAKING_GRADING_JOB_POLICY.claimLeaseMs,
      ),
      // The queue deadline is enforced atomically at claim: an outage that
      // replays queued BullMQ wake-ups cannot dispatch and bill expired jobs
      // before the sweep settles them.
      expireBefore: new Date(
        now.getTime() - SPEAKING_GRADING_JOB_POLICY.queueExpiryMs,
      ),
    });
    if (job === undefined) return;

    if (job.status === 'failed' && job.error?.code === 'JOB_EXPIRED') {
      recordSpeakingGradingJobExpired(this.dependencies.recordMetrics, job);
      observeSpeakingGradingJobOutcome(
        this.dependencies.recordOutcome,
        'failed',
      );
      if (job.environment === 'sandbox') {
        await this.dependencies.sandboxBudget
          .release(job.organizationId, job.jobId)
          .catch(() => undefined);
      }
      return;
    }

    if (job.environment !== input.environment) {
      await this.returnJobToQueue(job);
      return;
    }

    const permit = await this.dependencies.concurrencyLimiter.acquire({
      organizationId: job.organizationId,
      maxConcurrent: job.maxConcurrent,
      requestId: job.jobId,
      // A recovered claim can overlap this worker before the dispatch CAS.
      executionId: randomUUID(),
      environment: job.environment,
    });
    if (!permit.allowed) {
      recordSpeakingGradingJobPermitRefusal(
        this.dependencies.recordMetrics,
        job.environment,
      );
      await this.returnJobToQueue(job, true);
      return;
    }

    recordSpeakingGradingJobQueueWait(
      this.dependencies.recordMetrics,
      job,
      now,
    );

    try {
      await this.processClaimed(job, now);
    } finally {
      await permit.lease.release().catch(() => undefined);
    }
  }

  private async returnJobToQueue(
    job: SpeakingGradingJob,
    retry = false,
  ): Promise<void> {
    if (await this.dependencies.repository.returnToQueue(job.jobId)) {
      await this.dependencies.queue.enqueue({
        jobId: job.jobId,
        environment: job.environment,
        ...(retry
          ? { delayMs: SPEAKING_GRADING_JOB_POLICY.permitRetryDelayMs }
          : {}),
      });
    }
  }

  private async processClaimed(
    job: SpeakingGradingJob,
    claimedAt: Date,
  ): Promise<void> {
    try {
      const operationSuspension =
        this.dependencies.operationSuspension ?? OPERATION_ALWAYS_ENABLED;
      const recordSuspensionRefusal =
        this.dependencies.recordSuspensionRefusal ?? IGNORE_SUSPENSION_REFUSAL;
      await requireOperationEnabled(
        operationSuspension,
        QUESTION_GRADING,
        job.environment,
        recordSuspensionRefusal,
      );
    } catch (error) {
      if (error instanceof OperationSuspensionRefusalError) {
        await this.returnJobToQueue(job, true);
        return;
      }
      throw error;
    }
    const lookup = await this.dependencies.audioRepository.findUpload({
      assetId: job.audioAssetId,
      organizationId: job.organizationId,
      endUserId: job.endUserId,
      environment: job.environment,
    });
    const asset = lookup.kind === 'asset' ? lookup.asset : undefined;
    if (
      asset === undefined ||
      asset.retentionExpiresAt.getTime() <= this.now().getTime()
    ) {
      await this.failBeforeDispatch(job, AUDIO_ASSET_EXPIRED, claimedAt);
      return;
    }

    let audio: SpeakingAudio;
    try {
      audio = await this.dependencies.audioStorage.readObject({
        environment: asset.environment,
        objectKey: asset.objectKey,
        contentType: asset.contentType,
      });
    } catch (error) {
      if (error instanceof AppError && error.code === 'NOT_FOUND') {
        await this.failBeforeDispatch(job, AUDIO_ASSET_EXPIRED, claimedAt);
        return;
      }
      if (error instanceof AppError && error.code === 'PAYLOAD_TOO_LARGE') {
        await this.failBeforeDispatch(job, jobError(error), claimedAt);
        return;
      }
      throw error;
    }

    await this.dispatch(job, audio, asset.retentionExpiresAt, claimedAt);
  }

  private async failBeforeDispatch(
    job: SpeakingGradingJob,
    error: SpeakingGradingJobError,
    claimedAt: Date,
  ): Promise<void> {
    const failed = await this.fail(
      {
        jobId: job.jobId,
        error,
        onlyBeforeDispatch: true,
      },
      { job, claimedAt },
    );
    if (failed && job.environment === 'sandbox') {
      await this.dependencies.sandboxBudget
        .release(job.organizationId, job.jobId)
        .catch(() => undefined);
    }
  }

  private async fail(
    input: Omit<
      Parameters<SpeakingGradingJobRepositoryPort['fail']>[0],
      'completedAt'
    >,
    timing?: { readonly job: SpeakingGradingJob; readonly claimedAt: Date },
  ): Promise<boolean> {
    const completedAt = this.now();
    const failed = await this.dependencies.repository.fail({
      ...input,
      completedAt,
    });
    if (failed) {
      observeSpeakingGradingJobOutcome(
        this.dependencies.recordOutcome,
        'failed',
      );
      if (timing !== undefined) {
        recordSpeakingGradingJobDuration(
          this.dependencies.recordMetrics,
          timing.job.environment,
          timing.claimedAt,
          this.now(),
        );
      }
    }
    return failed;
  }

  private async dispatch(
    job: SpeakingGradingJob,
    audio: SpeakingAudio,
    assetExpiresAt: Date,
    claimedAt: Date,
  ): Promise<void> {
    const receivedAt = this.now();
    let dispatchStartedAt: Date | undefined;
    let result: {
      readonly data: SpeakingV2QuestionResult;
      readonly downstreamMs: number;
      readonly usage?: {
        readonly inputTokens?: number;
        readonly outputTokens?: number;
        readonly totalTokens?: number;
      };
      readonly models?: readonly {
        readonly provider: string;
        readonly name: string;
      }[];
      readonly aiProcessingMs?: number;
    };
    try {
      result = await this.dependencies.orchestrator.execute({
        operation: QUESTION_GRADING,
        input: {
          audio,
          part: job.request.part,
          questionId: job.request.questionId,
          ...(job.request.promptText === undefined
            ? {}
            : { promptText: job.request.promptText }),
          ...(job.request.testType === undefined
            ? {}
            : { testType: job.request.testType }),
          ...(job.request.testCode === undefined
            ? {}
            : { testCode: job.request.testCode }),
          ...(job.request.partResultId === undefined
            ? {}
            : { partResultId: job.request.partResultId }),
        },
        requestId: job.jobId,
        receivedAt,
        signal: new AbortController().signal,
        organizationId: job.organizationId,
        apiKeyId: job.apiKeyId,
        environment: job.environment,
        userId: job.endUserId,
        identityMode: job.identityMode,
        scopes: ['speaking.grade'],
        onBeforeDownstreamSend: async () => {
          if (dispatchStartedAt !== undefined) return;
          const now = this.now();
          if (assetExpiresAt.getTime() <= now.getTime()) {
            throw new SpeakingAudioAssetExpiredError();
          }
          if (
            !(await this.dependencies.repository.markDispatchStarted(
              job.jobId,
              now,
            ))
          ) {
            throw new SpeakingDispatchOwnershipLostError();
          }
          dispatchStartedAt = now;
        },
        onAiServiceAttemptSettled: (attempt) => {
          this.dependencies.meteringTelemetry.recordWorkerDispatch(attempt);
        },
      });
    } catch (error) {
      if (
        error instanceof SpeakingDispatchOwnershipLostError &&
        dispatchStartedAt === undefined
      ) {
        return;
      }
      if (
        error instanceof SpeakingAudioAssetExpiredError &&
        dispatchStartedAt === undefined
      ) {
        await this.failBeforeDispatch(job, AUDIO_ASSET_EXPIRED, claimedAt);
        return;
      }
      if (
        error instanceof OperationSuspensionRefusalError &&
        dispatchStartedAt === undefined
      ) {
        await this.returnJobToQueue(job, true);
        return;
      }
      if (dispatchStartedAt === undefined) {
        await this.failBeforeDispatch(job, jobError(error), claimedAt);
        return;
      }
      const settledAt = dispatchStartedAt;
      const failure = jobError(error);
      await this.finalize(job, settledAt, {
        outcome: meteringOutcome(error),
        httpStatus: error instanceof AppError ? error.httpStatus : 500,
        errorCode: failure.code,
        modelCalled: true,
      });
      await this.fail({ jobId: job.jobId, error: failure }, { job, claimedAt });
      return;
    }

    if (dispatchStartedAt === undefined) {
      await this.failBeforeDispatch(
        job,
        jobError(internalError('speaking send was not authorized')),
        claimedAt,
      );
      return;
    }
    const dispatchStartedAtForSettlement = dispatchStartedAt;

    const owner = {
      organizationId: job.organizationId,
      endUserId: job.endUserId,
      environment: job.environment,
    };
    try {
      const completedAt = this.now();
      const succeeded = await this.dependencies.repository.succeed({
        jobId: job.jobId,
        result: result.data,
        completedAt,
      });
      if (succeeded) {
        observeSpeakingGradingJobOutcome(
          this.dependencies.recordOutcome,
          'succeeded',
        );
        recordSpeakingGradingJobDuration(
          this.dependencies.recordMetrics,
          job.environment,
          claimedAt,
          this.now(),
        );
      } else if (
        (await this.dependencies.repository.findOwned(owner, job.jobId)) !==
        undefined
      ) {
        return;
      }
    } catch (error) {
      await this.fail(
        { jobId: job.jobId, error: jobError(error) },
        { job, claimedAt },
      );
      return;
    }

    const finalizeSuccess = () =>
      this.finalize(job, dispatchStartedAtForSettlement, {
        outcome: 'success',
        httpStatus: 200,
        modelCalled: true,
        ...(result.usage === undefined ? {} : { usage: result.usage }),
        ...(result.models === undefined ? {} : { models: result.models }),
        downstreamMs: result.downstreamMs,
        ...(result.aiProcessingMs === undefined
          ? {}
          : { aiProcessingMs: result.aiProcessingMs }),
      });
    if (job.environment === 'production' && job.quotaTracked) {
      await this.dependencies.repository
        .settleQuotaReservation({
          jobId: job.jobId,
          organizationId: job.organizationId,
          settle: finalizeSuccess,
        })
        .catch(() => undefined);
    } else {
      await finalizeSuccess();
      // Sandbox and quota-untracked jobs keep the existing best-effort release.
      await this.dependencies.repository
        .releaseQuotaReservation(job.jobId)
        .catch(() => undefined);
    }
  }

  private async finalize(
    job: SpeakingGradingJob,
    dispatchStartedAt: Date,
    input: SpeakingJobFinalizeInput,
  ): Promise<MeteringStatus | undefined> {
    let meteringStatus: MeteringStatus | undefined;
    await this.dependencies.finalizer
      .finalize({
        requestId: job.jobId,
        organizationId: job.organizationId,
        apiKeyId: job.apiKeyId,
        actorId: job.endUserId,
        operation: QUESTION_GRADING,
        environment: job.environment,
        outcome: input.outcome,
        httpStatus: input.httpStatus,
        ...(input.errorCode === undefined
          ? {}
          : { errorCode: input.errorCode }),
        modelCalled: input.modelCalled,
        quotaTracked: job.quotaTracked,
        ...(job.quotaUnverified ? { quotaUnverified: true } : {}),
        occurredAt: dispatchStartedAt,
        totalMs: Math.max(
          0,
          this.now().getTime() - dispatchStartedAt.getTime(),
        ),
        ...(input.usage === undefined ? {} : { usage: input.usage }),
        ...(input.models === undefined ? {} : { models: input.models }),
        ...(input.downstreamMs === undefined
          ? {}
          : { downstreamMs: input.downstreamMs }),
        ...(input.aiProcessingMs === undefined
          ? {}
          : { aiProcessingMs: input.aiProcessingMs }),
        onStatusWritten: (status) => {
          meteringStatus = status;
        },
      })
      .catch(() => undefined);
    return meteringStatus;
  }
}
