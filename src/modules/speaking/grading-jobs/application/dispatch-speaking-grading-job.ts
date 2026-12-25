import { AppError, internalError } from '@/common/errors/app-error';
import type { SpeakingAudio } from '@/contracts/speaking/grading';
import type { SpeakingV2QuestionResult } from '@/contracts/speaking/v2/question-result';
import type { ConcurrencyLimiterPort } from '@/modules/gateway/admission/application/concurrency-limiter.port';
import type { GradingOrchestratorPort } from '@/modules/gateway/graded-request/application/grading-orchestrator.port';
import {
  type OperationSuspensionPort,
  OperationSuspensionRefusalError,
  type OperationSuspensionRefusalRecorder,
} from '@/modules/gateway/public/graded-pipeline';
import type { SandboxDispatchBudgetPort } from '@/modules/gateway/public/sandbox-dispatch-budget';
import type {
  MeteringFinalizeInput,
  MeteringStatus,
} from '@/modules/metering/public/metering-finalizer';
import { storedMeteringEvidence } from '@/modules/metering/public/stored-metering-evidence';
import type { MeteringFinalizerPort } from '@/modules/metering/usage-recording/application/ports/metering-finalizer.port';
import type { MeteringTelemetryPort } from '@/modules/metering/usage-recording/application/ports/metering-telemetry.port';
import type {
  SpeakingAudioAssetStoragePort,
  SpeakingAudioUploadRepositoryPort,
} from '@/modules/speaking/audio/application/speaking-audio-upload.port';
import { settleSuccessfulSpeakingJob } from './settle-successful-speaking-job';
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
import { recordSpeakingGradingJobDuration } from './speaking-grading-job-metric-recorder';
import { SPEAKING_GRADING_JOB_POLICY } from './speaking-grading-job.policy';
import {
  type RecordSpeakingGradingJobOutcome,
  type SpeakingGradingJobMetricsPort,
  type SpeakingGradingJobQueuePort,
  type SpeakingGradingJobRepositoryPort,
  observeSpeakingGradingJobOutcome,
} from './speaking-grading-job.port';

export const QUESTION_GRADING = 'speaking.v2.question-grading' as const;

export const AUDIO_ASSET_EXPIRED: SpeakingGradingJobError = {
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
    | 'claimNext'
    | 'returnToQueue'
    | 'markDispatchStarted'
    | 'findOwned'
    | 'succeed'
    | 'recordLateMeteringEvidence'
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

export async function returnSpeakingJobToQueue(
  dependencies: ProcessSpeakingGradingJobDependencies,
  job: SpeakingGradingJob,
): Promise<void> {
  if (await dependencies.repository.returnToQueue(job.jobId)) {
    await dependencies.queue.enqueue({
      jobId: job.jobId,
      environment: job.environment,
      delayMs: SPEAKING_GRADING_JOB_POLICY.permitRetryDelayMs,
    });
  }
}

export async function failSpeakingJobBeforeDispatch(
  dependencies: ProcessSpeakingGradingJobDependencies,
  now: () => Date,
  job: SpeakingGradingJob,
  error: SpeakingGradingJobError,
  claimedAt: Date,
): Promise<void> {
  const failed = await failSpeakingGradingJob(
    dependencies,
    now,
    {
      jobId: job.jobId,
      error,
      onlyBeforeDispatch: true,
    },
    { job, claimedAt },
  );
  if (failed && job.environment === 'sandbox') {
    await dependencies.sandboxBudget
      .release(job.organizationId, job.jobId)
      .catch(() => undefined);
  }
}

export async function failSpeakingGradingJob(
  dependencies: ProcessSpeakingGradingJobDependencies,
  now: () => Date,
  input: Omit<
    Parameters<SpeakingGradingJobRepositoryPort['fail']>[0],
    'completedAt'
  >,
  timing?: { readonly job: SpeakingGradingJob; readonly claimedAt: Date },
): Promise<boolean> {
  const completedAt = now();
  const failed = await dependencies.repository.fail({
    ...input,
    completedAt,
  });
  if (failed) {
    observeSpeakingGradingJobOutcome(dependencies.recordOutcome, 'failed');
    if (timing !== undefined) {
      recordSpeakingGradingJobDuration(
        dependencies.recordMetrics,
        timing.job.environment,
        timing.claimedAt,
        now(),
      );
    }
  }
  return failed;
}

export async function dispatchSpeakingGradingJob(
  dependencies: ProcessSpeakingGradingJobDependencies,
  now: () => Date,
  job: SpeakingGradingJob,
  audio: SpeakingAudio,
  assetExpiresAt: Date,
  claimedAt: Date,
): Promise<void> {
  const receivedAt = now();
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
    result = await dependencies.orchestrator.execute({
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
        const current = now();
        if (assetExpiresAt.getTime() <= current.getTime()) {
          throw new SpeakingAudioAssetExpiredError();
        }
        if (
          !(await dependencies.repository.markDispatchStarted(
            job.jobId,
            current,
          ))
        ) {
          throw new SpeakingDispatchOwnershipLostError();
        }
        dispatchStartedAt = current;
      },
      onAiServiceAttemptSettled: (attempt) => {
        dependencies.meteringTelemetry.recordWorkerDispatch(attempt);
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
      await failSpeakingJobBeforeDispatch(
        dependencies,
        now,
        job,
        AUDIO_ASSET_EXPIRED,
        claimedAt,
      );
      return;
    }
    // AIHUB refused before anything was sent, for a reason that passes: the
    // operation is suspended, or this process is overloaded (ADR-0280).
    if (
      dispatchStartedAt === undefined &&
      (error instanceof OperationSuspensionRefusalError ||
        (error instanceof AppError && error.code === 'SERVICE_OVERLOADED'))
    ) {
      await returnSpeakingJobToQueue(dependencies, job);
      return;
    }
    if (dispatchStartedAt === undefined) {
      await failSpeakingJobBeforeDispatch(
        dependencies,
        now,
        job,
        jobError(error),
        claimedAt,
      );
      return;
    }
    const settledAt = dispatchStartedAt;
    const failure = jobError(error);
    await finalizeSpeakingGradingJob(dependencies, now, job, settledAt, {
      outcome: meteringOutcome(error),
      httpStatus: error instanceof AppError ? error.httpStatus : 500,
      errorCode: failure.code,
      modelCalled: true,
    });
    await failSpeakingGradingJob(
      dependencies,
      now,
      { jobId: job.jobId, error: failure },
      { job, claimedAt },
    );
    return;
  }

  if (dispatchStartedAt === undefined) {
    await failSpeakingJobBeforeDispatch(
      dependencies,
      now,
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
    const completedAt = now();
    // The evidence rides with the result (#510, ADR-0257): succeed stores
    // it in the same statement, so a commit whose acknowledgement is lost
    // still leaves durable evidence for the recovery sweep.
    const meteringEvidence = storedMeteringEvidence({
      attribution: {
        organizationId: job.organizationId,
        apiKeyId: job.apiKeyId,
        actorId: job.endUserId,
        operation: QUESTION_GRADING,
        environment: job.environment,
      },
      requestId: job.jobId,
      billingBasis: 'response',
      ...(result.usage === undefined ? {} : { usage: result.usage }),
      ...(result.models === undefined ? {} : { models: result.models }),
      downstreamMs: result.downstreamMs,
      ...(result.aiProcessingMs === undefined
        ? {}
        : { aiProcessingMs: result.aiProcessingMs }),
      totalMs: Math.max(
        0,
        completedAt.getTime() - dispatchStartedAtForSettlement.getTime(),
      ),
      occurredAt: dispatchStartedAtForSettlement,
      ...(job.quotaUnverified ? { quotaUnverified: true } : {}),
      billableRequests: 1,
    });
    const succeeded = await dependencies.repository.succeed({
      jobId: job.jobId,
      result: result.data,
      completedAt,
      meteringEvidence,
    });
    if (succeeded) {
      observeSpeakingGradingJobOutcome(dependencies.recordOutcome, 'succeeded');
      recordSpeakingGradingJobDuration(
        dependencies.recordMetrics,
        job.environment,
        claimedAt,
        now(),
      );
    } else {
      const owned = await dependencies.repository.findOwned(owner, job.jobId);
      if (owned?.status === 'failed') {
        // The sweep already ended this job while the provider call ran.
        // The caller cannot read the result, so the evidence is recorded
        // non-billable for the recovery sweep to write as telemetry. A
        // failure here throws: silently dropping the evidence would lose
        // the provider usage without a trace (#510).
        await dependencies.repository.recordLateMeteringEvidence({
          jobId: job.jobId,
          meteringEvidence: { ...meteringEvidence, billableRequests: 0 },
        });
        return;
      }
      if (owned !== undefined) {
        return;
      }
    }
  } catch (error) {
    // A succeed that committed but whose acknowledgement was lost lands
    // here: the conditional fail below cannot move a succeeded row, and
    // the evidence stored in the same statement lets the recovery sweep
    // write the original record (#510). A rolled-back succeed stored
    // neither result nor evidence, so the fail stands as before.
    await failSpeakingGradingJob(
      dependencies,
      now,
      { jobId: job.jobId, error: jobError(error) },
      { job, claimedAt },
    );
    return;
  }

  const finalizeSuccess = async () =>
    finalizeSpeakingGradingJob(
      dependencies,
      now,
      job,
      dispatchStartedAtForSettlement,
      {
        outcome: 'success',
        httpStatus: 200,
        modelCalled: true,
        ...(result.usage === undefined ? {} : { usage: result.usage }),
        ...(result.models === undefined ? {} : { models: result.models }),
        downstreamMs: result.downstreamMs,
        ...(result.aiProcessingMs === undefined
          ? {}
          : { aiProcessingMs: result.aiProcessingMs }),
      },
    );
  await settleSuccessfulSpeakingJob({
    job,
    repository: dependencies.repository,
    finalize: finalizeSuccess,
  });
}

export async function finalizeSpeakingGradingJob(
  dependencies: ProcessSpeakingGradingJobDependencies,
  now: () => Date,
  job: SpeakingGradingJob,
  dispatchStartedAt: Date,
  input: SpeakingJobFinalizeInput,
): Promise<MeteringStatus | undefined> {
  let meteringStatus: MeteringStatus | undefined;
  await dependencies.finalizer
    .finalize({
      requestId: job.jobId,
      organizationId: job.organizationId,
      apiKeyId: job.apiKeyId,
      actorId: job.endUserId,
      operation: QUESTION_GRADING,
      environment: job.environment,
      outcome: input.outcome,
      httpStatus: input.httpStatus,
      ...(input.errorCode === undefined ? {} : { errorCode: input.errorCode }),
      modelCalled: input.modelCalled,
      quotaTracked: job.quotaTracked,
      ...(job.quotaUnverified ? { quotaUnverified: true } : {}),
      occurredAt: dispatchStartedAt,
      totalMs: Math.max(0, now().getTime() - dispatchStartedAt.getTime()),
      ...(input.usage === undefined ? {} : { usage: input.usage }),
      ...(input.models === undefined ? {} : { models: input.models }),
      ...(input.downstreamMs === undefined
        ? {}
        : { downstreamMs: input.downstreamMs }),
      ...(input.aiProcessingMs === undefined
        ? {}
        : { aiProcessingMs: input.aiProcessingMs }),
      onRecordResolved: (status) => {
        meteringStatus = status;
      },
    })
    .catch(() => undefined);
  return meteringStatus;
}
