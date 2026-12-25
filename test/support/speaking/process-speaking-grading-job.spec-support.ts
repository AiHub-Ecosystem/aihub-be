import { Blob } from 'node:buffer';
import { readFileSync } from 'node:fs';
import { AppError } from '@/common/errors/app-error';

import { getMetrics } from '@/common/observability/metrics/metrics';
import type { SpeakingAudio } from '@/contracts/speaking/grading';
import type { SpeakingV2QuestionResult } from '@/contracts/speaking/v2/question-result';
import type { ConcurrencyLimiterPort } from '@/modules/gateway/admission/application/concurrency-limiter.port';
import type {
  BaseGradingCommand,
  GradingOrchestratorPort,
} from '@/modules/gateway/graded-request/application/grading-orchestrator.port';
import { OperationSuspensionRefusalError } from '@/modules/gateway/public/graded-pipeline';
import type { SandboxDispatchBudgetPort } from '@/modules/gateway/public/sandbox-dispatch-budget';
import type {
  MeteringFinalizeInput,
  MeteringFinalizerPort,
  MeteringWriteResult,
} from '@/modules/metering/usage-recording/application/ports/metering-finalizer.port';
import type {
  SpeakingAudioAssetStoragePort,
  SpeakingAudioUploadRepositoryPort,
} from '@/modules/speaking/audio/application/speaking-audio-upload.port';
import type { SpeakingAudioAsset } from '@/modules/speaking/audio/domain/speaking-audio-asset';
import { ProcessSpeakingGradingJob } from '@/modules/speaking/grading-jobs/application/process-speaking-grading-job';
import type {
  SpeakingGradingJob,
  SpeakingGradingJobError,
} from '@/modules/speaking/grading-jobs/application/speaking-grading-job';
import type {
  SpeakingGradingJobMetricsPort,
  SpeakingGradingJobQueuePort,
  SpeakingGradingJobRepositoryPort,
  SpeakingGradingJobWithOrganizationClass,
} from '@/modules/speaking/grading-jobs/application/speaking-grading-job.port';
import { speakingJobMeteringTelemetry } from './speaking-grading-jobs.fixtures';

export const NOW = new Date('2026-11-08T01:00:00.000Z');
export const job: SpeakingGradingJobWithOrganizationClass = {
  jobId: 'sgj_01J00000000000000000000001',
  organizationId: 'org_acme',
  endUserId: 'user_acme',
  environment: 'sandbox',
  identityMode: 'declared_id',
  apiKeyId: 'ak_acme',
  maxConcurrent: 3,
  quotaTracked: true,
  quotaUnverified: false,
  audioAssetId: 'aud_01J00000000000000000000001',
  request: { part: 1, questionId: 'question-1' },
  status: 'queued',
  createdAt: NOW,
  organizationClass: 'sandbox',
};
export const questionResult = {
  ...(
    JSON.parse(
      readFileSync(
        'test/fixtures/ai-speaking/grading-v2-question-post.200.json',
        'utf8',
      ),
    ) as { readonly data: SpeakingV2QuestionResult }
  ).data,
  error_priority: [],
};
export const asset: SpeakingAudioAsset = {
  assetId: job.audioAssetId,
  organizationId: job.organizationId,
  endUserId: job.endUserId,
  environment: job.environment,
  objectKey: 'orgs/org_acme/speaking/aud_01J00000000000000000000001/original',
  contentType: 'audio/wav',
  byteSize: 1_024,
  acceptedAt: NOW,
  retentionExpiresAt: new Date('2026-12-08T01:00:00.000Z'),
};
export const productionJob = {
  ...job,
  environment: 'production',
  organizationClass: 'provisioned',
} as const;
export const productionAsset = { ...asset, environment: 'production' } as const;
export const soonExpiringAsset = {
  ...asset,
  retentionExpiresAt: new Date(NOW.getTime() + 10),
};
export const audio: SpeakingAudio = {
  blob: new Blob([Buffer.from('audio bytes')], { type: 'audio/wav' }),
  filename: 'audio.wav',
  contentType: 'audio/wav',
};

export function harness(
  options: {
    readonly claimed?: SpeakingGradingJobWithOrganizationClass | null;
    readonly audioAsset?: SpeakingAudioAsset | null;
    readonly readError?: unknown;
    readonly advanceReadClockMs?: number;
    readonly dispatchError?: unknown;
    readonly attempt?: {
      outcome: 'success' | 'downstream_error';
      downstreamMs: number;
    };
    readonly succeedError?: unknown;
    readonly permit?: 'allowed' | 'denied';
    readonly acquireError?: unknown;
    readonly markDispatchStarted?: boolean;
    readonly suspended?: boolean;
    readonly advanceMarkClockMs?: number;
    readonly advanceClockMs?: number;
    readonly advanceSettlementClockMs?: number;
    readonly succeed?: boolean;
    readonly jobAfterSucceed?: SpeakingGradingJob | null;
  } = {},
) {
  let clock = new Date(NOW);
  const release = jest.fn(async () => undefined);
  const repository = {
    claimNext: jest.fn(async () =>
      options.claimed === null
        ? undefined
        : (options.claimed ?? { ...job, status: 'running' as const }),
    ),
    returnToQueue: jest.fn(async () => true),
    markDispatchStarted: jest.fn(async () => {
      clock = new Date(clock.getTime() + (options.advanceMarkClockMs ?? 0));
      return options.markDispatchStarted ?? true;
    }),
    findOwned: jest.fn(async () =>
      options.jobAfterSucceed === null
        ? undefined
        : (options.jobAfterSucceed ?? { ...job, status: 'running' as const }),
    ),
    succeed: jest.fn(async () => {
      if (options.succeedError !== undefined) throw options.succeedError;
      clock = new Date(
        clock.getTime() + (options.advanceSettlementClockMs ?? 0),
      );
      return options.succeed ?? true;
    }),
    recordLateMeteringEvidence: jest.fn(async () => true),
    releaseQuotaReservation: jest.fn(async () => true),
    settleQuotaReservation: jest.fn(
      async (
        input: Parameters<
          SpeakingGradingJobRepositoryPort['settleQuotaReservation']
        >[0],
      ) => {
        await input.settle();
      },
    ),
    fail: jest.fn(async (): Promise<boolean> => {
      clock = new Date(
        clock.getTime() + (options.advanceSettlementClockMs ?? 0),
      );
      return true;
    }),
  } satisfies Pick<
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
  const queue = {
    enqueue: jest.fn(async () => undefined),
  } satisfies Pick<SpeakingGradingJobQueuePort, 'enqueue'>;
  const audioRepository = {
    findUpload: jest.fn(async () =>
      options.audioAsset === undefined
        ? { kind: 'asset' as const, asset }
        : options.audioAsset === null
          ? { kind: 'missing' as const }
          : { kind: 'asset' as const, asset: options.audioAsset },
    ),
  } satisfies Pick<SpeakingAudioUploadRepositoryPort, 'findUpload'>;
  const audioStorage = {
    readObject: jest.fn(async () => {
      if (options.readError !== undefined) throw options.readError;
      clock = new Date(clock.getTime() + (options.advanceReadClockMs ?? 0));
      return audio;
    }),
  } satisfies Pick<SpeakingAudioAssetStoragePort, 'readObject'>;
  const concurrencyLimiter = {
    acquire: jest.fn(async () => {
      if (options.acquireError !== undefined) throw options.acquireError;
      return options.permit === 'denied'
        ? { allowed: false as const, retryAfterMs: 10_000 }
        : { allowed: true as const, lease: { release } };
    }),
  } satisfies ConcurrencyLimiterPort;
  const execute = jest.fn(async (command: BaseGradingCommand) => {
    // Both refusals happen before the dispatcher authorizes the send.
    if (
      options.dispatchError instanceof OperationSuspensionRefusalError ||
      (options.dispatchError instanceof AppError &&
        options.dispatchError.code === 'SERVICE_OVERLOADED')
    ) {
      throw options.dispatchError;
    }
    await command.onBeforeDownstreamSend?.();
    if (options.attempt !== undefined) {
      command.onAiServiceAttemptSettled?.({
        operation: command.operation,
        ...options.attempt,
      });
    }
    if (options.dispatchError !== undefined) throw options.dispatchError;
    clock = new Date(clock.getTime() + (options.advanceClockMs ?? 0));
    return {
      operation: 'speaking.v2.question-grading',
      data: questionResult,
      downstreamMs: 123,
      usage: { inputTokens: 10, outputTokens: 20, totalTokens: 30 },
      models: [{ provider: 'example', name: 'model' }],
      aiProcessingMs: 100,
    };
  });
  const orchestrator = { execute } as unknown as GradingOrchestratorPort;
  const finalize = jest.fn(
    async (_input: MeteringFinalizeInput): Promise<MeteringWriteResult> =>
      'landed',
  );
  const recordUndeliveredResponse = jest.fn(async () => undefined);
  const finalizer = {
    finalize,
    recordUndeliveredResponse,
  } satisfies MeteringFinalizerPort;
  const sandboxRelease = jest.fn(async () => undefined);
  const sandboxBudget = { release: sandboxRelease } satisfies Pick<
    SandboxDispatchBudgetPort,
    'release'
  >;
  const recordOutcome = jest.fn();
  const recordMetrics = {
    recordQueueWait: jest.fn(),
    recordDuration: jest.fn(),
    recordExpired: jest.fn(),
    recordPermitRefusal: jest.fn(),
  } satisfies SpeakingGradingJobMetricsPort;
  const processor = new ProcessSpeakingGradingJob({
    repository,
    queue,
    audioRepository,
    audioStorage,
    concurrencyLimiter,
    orchestrator,
    finalizer,
    meteringTelemetry: speakingJobMeteringTelemetry,
    recordOutcome,
    recordMetrics,
    sandboxBudget,
    operationSuspension: {
      isSuspended: async () => options.suspended ?? false,
    },
    recordSuspensionRefusal: jest.fn(),
    now: () => new Date(clock),
  });
  return {
    processor,
    repository,
    queue,
    audioRepository,
    audioStorage,
    concurrencyLimiter,
    execute,
    finalize,
    release,
    sandboxRelease,
    recordOutcome,
    recordMetrics,
  };
}

export function expectExpiredAssetCleanup(
  subject: ReturnType<typeof harness>,
  includeJobId = false,
  dispatchStarted = false,
) {
  expect(subject.repository.fail).toHaveBeenCalledWith(
    expect.objectContaining({
      ...(includeJobId ? { jobId: job.jobId } : {}),
      onlyBeforeDispatch: true,
      // oxlint-disable-next-line typescript/no-unnecessary-type-assertion -- narrows the matcher result so no-unsafe-assignment stays clean
      error: expect.objectContaining({
        code: 'AUDIO_ASSET_EXPIRED',
      }) as unknown as SpeakingGradingJobError,
    }),
  );
  expect(subject.sandboxRelease).toHaveBeenCalledWith(
    job.organizationId,
    job.jobId,
  );
  expect(subject.repository.markDispatchStarted).not.toHaveBeenCalled();
  expect(subject.execute).toHaveBeenCalledTimes(dispatchStarted ? 1 : 0);
  expect(subject.finalize).not.toHaveBeenCalled();
  expect(subject.release).toHaveBeenCalledTimes(1);
}

export async function dispatchMetrics(outcome: 'success' | 'downstream_error') {
  const samples = (await getMetrics()).split('\n');
  const operation = 'operation="speaking.v2.question-grading"';
  const value = (sample: string): number =>
    Number(
      samples
        .find((line) => line.startsWith(`${sample} `))
        ?.split(' ')
        .at(-1) ?? 0,
    );
  return {
    attempts: value(
      `aihub_worker_dispatch_attempts_total{${operation},outcome="${outcome}"}`,
    ),
    observations: value(
      `aihub_downstream_duration_seconds_count{${operation},transport="worker"}`,
    ),
    seconds: value(
      `aihub_downstream_duration_seconds_sum{${operation},transport="worker"}`,
    ),
  };
}
