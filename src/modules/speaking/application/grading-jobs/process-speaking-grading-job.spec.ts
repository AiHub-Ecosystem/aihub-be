import { Blob } from 'node:buffer';
import { readFileSync } from 'node:fs';

import { AppError } from '@/common/errors/app-error';
import { getMetrics } from '@/common/observability/metrics/metrics';
import type { SpeakingAudio } from '@/contracts/speaking/grading';
import type { SpeakingV2QuestionResult } from '@/contracts/speaking/v2/question-result';
import type { ConcurrencyLimiterPort } from '@/modules/gateway/application/concurrency-limiter.port';
import type {
  BaseGradingCommand,
  GradingOrchestratorPort,
} from '@/modules/gateway/application/graded-request/grading-orchestrator.port';
import { OperationSuspensionRefusalError } from '@/modules/gateway/public/graded-pipeline';
import type { SandboxDispatchBudgetPort } from '@/modules/gateway/public/sandbox-dispatch-budget';
import type {
  MeteringFinalizeInput,
  MeteringFinalizerPort,
} from '@/modules/metering/application/usage-recording/metering-finalizer.port';
import type {
  SpeakingAudioAssetStoragePort,
  SpeakingAudioUploadRepositoryPort,
} from '@/modules/speaking/application/audio/speaking-audio-upload.port';
import type { SpeakingAudioAsset } from '@/modules/speaking/domain/speaking-audio-asset';
import { speakingJobMeteringTelemetry } from '../../../../../test/support/speaking/speaking-grading-jobs.fixtures';
import { ProcessSpeakingGradingJob } from './process-speaking-grading-job';
import type {
  SpeakingGradingJob,
  SpeakingGradingJobError,
} from './speaking-grading-job';
import { SPEAKING_GRADING_JOB_POLICY } from './speaking-grading-job.policy';
import type {
  SpeakingGradingJobMetricsPort,
  SpeakingGradingJobQueuePort,
  SpeakingGradingJobRepositoryPort,
  SpeakingGradingJobWithOrganizationClass,
} from './speaking-grading-job.port';

const NOW = new Date('2026-11-08T01:00:00.000Z');
const job: SpeakingGradingJobWithOrganizationClass = {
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
const questionResult = {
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
const asset: SpeakingAudioAsset = {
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
const productionJob = {
  ...job,
  environment: 'production',
  organizationClass: 'provisioned',
} as const;
const productionAsset = { ...asset, environment: 'production' } as const;
const soonExpiringAsset = {
  ...asset,
  retentionExpiresAt: new Date(NOW.getTime() + 10),
};
const audio: SpeakingAudio = {
  blob: new Blob([Buffer.from('audio bytes')], { type: 'audio/wav' }),
  filename: 'audio.wav',
  contentType: 'audio/wav',
};

function harness(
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
    claim: jest.fn(async () =>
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
    | 'claim'
    | 'returnToQueue'
    | 'markDispatchStarted'
    | 'findOwned'
    | 'succeed'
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
    if (options.dispatchError instanceof OperationSuspensionRefusalError) {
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
  const finalize = jest.fn(async (_input: MeteringFinalizeInput) => undefined);
  const finalizer = { finalize } satisfies MeteringFinalizerPort;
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

function expectExpiredAssetCleanup(
  subject: ReturnType<typeof harness>,
  includeJobId = false,
  dispatchStarted = false,
) {
  expect(subject.repository.fail).toHaveBeenCalledWith(
    expect.objectContaining({
      ...(includeJobId ? { jobId: job.jobId } : {}),
      onlyBeforeDispatch: true,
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

async function dispatchMetrics(outcome: 'success' | 'downstream_error') {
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

describe('ProcessSpeakingGradingJob', () => {
  it('keeps a suspended job queued with the same ID and delayed retry', async () => {
    const subject = harness({ suspended: true });

    await subject.processor.execute({
      jobId: job.jobId,
      environment: job.environment,
    });

    expect(subject.repository.returnToQueue).toHaveBeenCalledWith(job.jobId);
    expect(subject.queue.enqueue).toHaveBeenCalledWith({
      jobId: job.jobId,
      environment: job.environment,
      delayMs: SPEAKING_GRADING_JOB_POLICY.permitRetryDelayMs,
    });
    expect(subject.audioRepository.findUpload).not.toHaveBeenCalled();
    expect(subject.execute).not.toHaveBeenCalled();
    expect(subject.repository.fail).not.toHaveBeenCalled();
    expect(subject.finalize).not.toHaveBeenCalled();
  });

  it('returns a final-gate suspension refusal to the queue without metering', async () => {
    const subject = harness({
      dispatchError: new OperationSuspensionRefusalError('suspended'),
    });

    await subject.processor.execute({
      jobId: job.jobId,
      environment: job.environment,
    });

    expect(subject.repository.markDispatchStarted).not.toHaveBeenCalled();
    expect(subject.repository.returnToQueue).toHaveBeenCalledWith(job.jobId);
    expect(subject.queue.enqueue).toHaveBeenCalledWith({
      jobId: job.jobId,
      environment: job.environment,
      delayMs: SPEAKING_GRADING_JOB_POLICY.permitRetryDelayMs,
    });
    expect(subject.repository.fail).not.toHaveBeenCalled();
    expect(subject.finalize).not.toHaveBeenCalled();
  });
  it('exports both worker dispatch outcomes and the latency count at zero before a job runs', async () => {
    const metrics = await getMetrics();
    for (const outcome of ['success', 'downstream_error']) {
      expect(metrics).toContain(
        `aihub_worker_dispatch_attempts_total{operation="speaking.v2.question-grading",outcome="${outcome}"} 0\n`,
      );
    }
    expect(metrics).toContain(
      'aihub_downstream_duration_seconds_count{operation="speaking.v2.question-grading",transport="worker"} 0\n',
    );
  });

  it.each([
    [undefined, 'success', 123],
    ['AI_SERVICE_ERROR', 'downstream_error', 456],
    ['AI_SERVICE_TIMEOUT', 'downstream_error', 300_000],
  ] as const)(
    'exports dispatch telemetry for %s even if job settlement is lost',
    async (code, outcome, downstreamMs) => {
      const before = await dispatchMetrics(outcome);
      const subject = harness({
        attempt: { outcome, downstreamMs },
        succeed: false,
        jobAfterSucceed: null,
        ...(code === undefined
          ? {}
          : {
              dispatchError: new AppError({
                code,
                message: 'AI Service failed',
                retryable: true,
              }),
            }),
      });
      if (code !== undefined)
        subject.repository.fail.mockResolvedValueOnce(false);

      await subject.processor.execute({
        jobId: job.jobId,
        environment: job.environment,
      });

      const after = await dispatchMetrics(outcome);
      expect(after.attempts).toBe(before.attempts + 1);
      expect(subject.recordOutcome).not.toHaveBeenCalled();
      expect(subject.recordMetrics.recordDuration).not.toHaveBeenCalled();
      expect(after.observations).toBe(before.observations + 1);
      expect(after.seconds - before.seconds).toBeCloseTo(downstreamMs / 1_000);
    },
  );

  it('exports no dispatch telemetry for a pre-dispatch refusal', async () => {
    const before = await dispatchMetrics('downstream_error');
    const subject = harness({
      dispatchError: new AppError({
        code: 'AI_SERVICE_UNAVAILABLE',
        message: 'Circuit breaker open',
        retryable: true,
      }),
    });

    await subject.processor.execute({
      jobId: job.jobId,
      environment: job.environment,
    });

    expect(await dispatchMetrics('downstream_error')).toEqual(before);
  });
  it('skips a duplicate delivery when the conditional claim loses', async () => {
    const subject = harness({ claimed: null });

    await subject.processor.execute({
      jobId: job.jobId,
      environment: job.environment,
    });

    expect(subject.concurrencyLimiter.acquire).not.toHaveBeenCalled();
    expect(subject.execute).not.toHaveBeenCalled();
    expect(subject.finalize).not.toHaveBeenCalled();
  });

  it('returns a job to the queue with the policy delay when no permit is available', async () => {
    const subject = harness({ permit: 'denied' });

    await subject.processor.execute({
      jobId: job.jobId,
      environment: job.environment,
    });

    expect(subject.concurrencyLimiter.acquire).toHaveBeenCalledWith({
      organizationId: job.organizationId,
      maxConcurrent: job.maxConcurrent,
      requestId: job.jobId,
      executionId: expect.any(String) as string,
      environment: job.environment,
    });
    expect(subject.repository.returnToQueue).toHaveBeenCalledWith(job.jobId);
    expect(subject.queue.enqueue).toHaveBeenCalledWith({
      jobId: job.jobId,
      environment: job.environment,
      delayMs: SPEAKING_GRADING_JOB_POLICY.permitRetryDelayMs,
    });
    expect(subject.audioRepository.findUpload).not.toHaveBeenCalled();
    expect(subject.release).not.toHaveBeenCalled();
    expect(subject.recordMetrics.recordPermitRefusal).toHaveBeenCalledWith({
      environment: job.environment,
    });
    expect(subject.recordMetrics.recordQueueWait).not.toHaveBeenCalled();
  });

  it('uses the claim Organization class even when provisioned terms match self-serve', async () => {
    const createdAt = new Date(NOW.getTime() - 5_000);
    const subject = harness({
      claimed: {
        ...job,
        environment: 'production',
        createdAt,
        maxConcurrent: 5,
        quotaTracked: true,
        organizationClass: 'provisioned',
      },
      audioAsset: { ...asset, environment: 'production' },
    });

    await subject.processor.execute({
      jobId: job.jobId,
      environment: 'production',
    });

    expect(subject.recordMetrics.recordQueueWait).toHaveBeenCalledWith({
      environment: 'production',
      organizationClass: 'provisioned',
      seconds: 5,
    });
  });

  it('records duration through the committed successful settlement', async () => {
    const subject = harness({
      advanceReadClockMs: 3_000,
      advanceClockMs: 30_000,
      advanceSettlementClockMs: 2_000,
    });

    await subject.processor.execute({
      jobId: job.jobId,
      environment: job.environment,
    });

    expect(subject.recordMetrics.recordDuration).toHaveBeenCalledWith({
      environment: 'sandbox',
      seconds: 35,
    });
  });

  it('records duration through the committed failed settlement', async () => {
    const subject = harness({
      audioAsset: null,
      advanceSettlementClockMs: 2_000,
    });

    await subject.processor.execute({
      jobId: job.jobId,
      environment: job.environment,
    });

    expect(subject.recordMetrics.recordDuration).toHaveBeenCalledWith({
      environment: 'sandbox',
      seconds: 2,
    });
  });

  it('records a job expired atomically at claim once with its bounded labels', async () => {
    const expired: SpeakingGradingJobWithOrganizationClass = {
      ...job,
      organizationClass: 'sandbox',
      status: 'failed',
      error: {
        code: 'JOB_EXPIRED',
        message: 'Speaking grading job expired before dispatch',
        retryable: true,
      },
    };
    const subject = harness({ claimed: expired });

    await subject.processor.execute({
      jobId: job.jobId,
      environment: job.environment,
    });

    expect(subject.recordMetrics.recordExpired).toHaveBeenCalledWith({
      environment: 'sandbox',
      organizationClass: 'sandbox',
      count: 1,
    });
    expect(subject.recordOutcome).toHaveBeenCalledWith('failed', 1);
    expect(subject.sandboxRelease).toHaveBeenCalledWith(
      job.organizationId,
      job.jobId,
    );
    expect(subject.concurrencyLimiter.acquire).not.toHaveBeenCalled();
    expect(subject.recordMetrics.recordQueueWait).not.toHaveBeenCalled();
  });

  it('keeps the retryable acquire error and leaves the job for the claim lease to requeue', async () => {
    const unavailable = new AppError({
      code: 'REDIS_UNAVAILABLE',
      message: 'Grading controls are temporarily unavailable',
      retryable: true,
      retryAfterMs: 1_200,
    });
    const subject = harness({ acquireError: unavailable });

    await expect(
      subject.processor.execute({
        jobId: job.jobId,
        environment: job.environment,
      }),
    ).rejects.toBe(unavailable);

    expect(subject.repository.returnToQueue).not.toHaveBeenCalled();
    expect(subject.queue.enqueue).not.toHaveBeenCalled();
    expect(subject.repository.fail).not.toHaveBeenCalled();
    expect(subject.repository.markDispatchStarted).not.toHaveBeenCalled();
    expect(subject.execute).not.toHaveBeenCalled();
  });

  it('fails an expired asset before dispatch and releases its Sandbox reservation and permit', async () => {
    const subject = harness({
      audioAsset: { ...asset, retentionExpiresAt: new Date(NOW.getTime() - 1) },
    });

    await subject.processor.execute({
      jobId: job.jobId,
      environment: job.environment,
    });

    expectExpiredAssetCleanup(subject, true);
    expect(subject.repository.fail).toHaveBeenCalled();
  });

  it.each([10, 11])(
    'refuses an audio read that reaches expiry after %i ms',
    async (advanceReadClockMs) => {
      const subject = harness({
        audioAsset: soonExpiringAsset,
        advanceReadClockMs,
      });

      await subject.processor.execute({
        jobId: job.jobId,
        environment: job.environment,
      });

      expect(subject.audioStorage.readObject).toHaveBeenCalledTimes(1);
      expectExpiredAssetCleanup(subject, true, true);
    },
  );

  it('dispatches once when the audio is eligible before the dispatch mark write', async () => {
    const subject = harness({
      audioAsset: soonExpiringAsset,
      advanceReadClockMs: 9,
      advanceMarkClockMs: 2,
    });

    await subject.processor.execute({
      jobId: job.jobId,
      environment: job.environment,
    });

    expect(subject.repository.markDispatchStarted).toHaveBeenCalledWith(
      job.jobId,
      new Date(NOW.getTime() + 9),
    );
    expect(subject.execute).toHaveBeenCalledTimes(1);
    expect(subject.repository.fail).not.toHaveBeenCalled();
  });

  it('keeps the Sandbox reservation when the pre-dispatch failure loses', async () => {
    const subject = harness({
      audioAsset: soonExpiringAsset,
      advanceReadClockMs: 11,
    });
    subject.repository.fail.mockResolvedValueOnce(false);

    await subject.processor.execute({
      jobId: job.jobId,
      environment: job.environment,
    });

    expect(subject.repository.fail).toHaveBeenCalledWith(
      expect.objectContaining({ onlyBeforeDispatch: true }),
    );
    expect(subject.sandboxRelease).not.toHaveBeenCalled();
    expect(subject.execute).toHaveBeenCalledTimes(1);
    expect(subject.release).toHaveBeenCalledTimes(1);
  });

  it('maps a missing object to AUDIO_ASSET_EXPIRED before dispatch', async () => {
    const subject = harness({
      readError: new AppError({
        code: 'NOT_FOUND',
        message: 'Speaking audio object was not found',
        retryable: false,
      }),
    });

    await subject.processor.execute({
      jobId: job.jobId,
      environment: job.environment,
    });

    expectExpiredAssetCleanup(subject);
    expect(subject.repository.fail).toHaveBeenCalled();
  });

  it('settles the captured provider result and finalizes metering once', async () => {
    const subject = harness({
      claimed: { ...productionJob, status: 'running' },
      audioAsset: productionAsset,
      advanceClockMs: 321,
    });

    await subject.processor.execute({
      jobId: productionJob.jobId,
      environment: productionJob.environment,
    });

    expect(subject.repository.succeed).toHaveBeenCalledWith({
      jobId: job.jobId,
      result: questionResult,
      completedAt: new Date(NOW.getTime() + 321),
    });
    expect(subject.execute).toHaveBeenCalledWith(
      expect.objectContaining({ identityMode: job.identityMode }),
    );
    expect(subject.finalize).toHaveBeenCalledTimes(1);
    expect(subject.finalize).toHaveBeenCalledWith(
      expect.objectContaining({
        requestId: job.jobId,
        organizationId: job.organizationId,
        apiKeyId: job.apiKeyId,
        actorId: job.endUserId,
        operation: 'speaking.v2.question-grading',
        environment: productionJob.environment,
        outcome: 'success',
        quotaTracked: true,
        occurredAt: NOW,
        modelCalled: true,
        totalMs: 321,
      }),
    );
    const settlement =
      subject.repository.settleQuotaReservation.mock.calls[0]?.[0];
    expect(settlement).toMatchObject({
      jobId: job.jobId,
      organizationId: job.organizationId,
    });
    expect(typeof settlement?.settle).toBe('function');
    expect(subject.repository.releaseQuotaReservation).not.toHaveBeenCalled();
    expect(subject.release).toHaveBeenCalledTimes(1);
    expect(subject.recordOutcome).toHaveBeenCalledTimes(1);
    expect(subject.recordOutcome).toHaveBeenCalledWith('succeeded', 1);
  });

  it('finalizes a dispatched success when erasure removed the job before completion', async () => {
    const subject = harness({
      claimed: { ...productionJob, status: 'running' },
      audioAsset: productionAsset,
      succeed: false,
      jobAfterSucceed: null,
    });

    await subject.processor.execute({
      jobId: productionJob.jobId,
      environment: productionJob.environment,
    });

    expect(subject.repository.findOwned).toHaveBeenCalledWith(
      {
        organizationId: productionJob.organizationId,
        endUserId: productionJob.endUserId,
        environment: productionJob.environment,
      },
      job.jobId,
    );
    expect(subject.finalize).toHaveBeenCalledWith(
      expect.objectContaining({ outcome: 'success', modelCalled: true }),
    );
    expect(subject.repository.settleQuotaReservation).toHaveBeenCalledWith(
      expect.objectContaining({ jobId: job.jobId }),
    );
    expect(subject.repository.releaseQuotaReservation).not.toHaveBeenCalled();
    expect(subject.finalize).toHaveBeenCalledTimes(1);
    expect(subject.execute).toHaveBeenCalledTimes(1);
    expect(subject.queue.enqueue).not.toHaveBeenCalled();
  });

  it('does not finalize a dispatched success when the job still exists after completion fails', async () => {
    const subject = harness({
      succeed: false,
      jobAfterSucceed: { ...job, status: 'failed' },
    });

    await subject.processor.execute({
      jobId: job.jobId,
      environment: job.environment,
    });

    expect(subject.finalize).not.toHaveBeenCalled();
    expect(subject.repository.releaseQuotaReservation).not.toHaveBeenCalled();
  });

  it('meters outside the lock when quota settlement cannot start, instead of failing the worker', async () => {
    const subject = harness({
      claimed: { ...productionJob, status: 'running' },
      audioAsset: productionAsset,
      advanceClockMs: 321,
    });
    subject.repository.settleQuotaReservation.mockRejectedValueOnce(
      new Error('store unavailable'),
    );

    await expect(
      subject.processor.execute({
        jobId: productionJob.jobId,
        environment: productionJob.environment,
      }),
    ).resolves.toBeUndefined();

    expect(subject.repository.settleQuotaReservation).toHaveBeenCalledTimes(1);
    expect(subject.repository.releaseQuotaReservation).not.toHaveBeenCalled();
    // The settlement lock could not be taken, which skips the callback, so the
    // attempt must still meter outside the lock rather than vanish.
    expect(subject.finalize).toHaveBeenCalledTimes(1);
    expect(subject.release).toHaveBeenCalledTimes(1);
  });

  it('stores the synchronous AUDIO_UNREADABLE code and still finalizes the dispatched attempt', async () => {
    const subject = harness({
      dispatchError: new AppError({
        code: 'AUDIO_UNREADABLE',
        message: 'Speaking audio could not be decoded',
        retryable: false,
      }),
    });

    await subject.processor.execute({
      jobId: job.jobId,
      environment: job.environment,
    });

    expect(subject.repository.fail).toHaveBeenCalledWith(
      expect.objectContaining({
        jobId: job.jobId,
        error: expect.objectContaining({
          code: 'AUDIO_UNREADABLE',
          retryable: false,
        }) as unknown as SpeakingGradingJobError,
      }),
    );
    expect(subject.finalize).toHaveBeenCalledTimes(1);
    expect(subject.finalize).toHaveBeenCalledWith(
      expect.objectContaining({
        outcome: 'client_error',
        errorCode: 'AUDIO_UNREADABLE',
        modelCalled: true,
      }),
    );
    expect(subject.sandboxRelease).not.toHaveBeenCalled();
    expect(subject.release).toHaveBeenCalledTimes(1);
  });

  it('releases the permit if the dispatch mark no longer wins', async () => {
    const subject = harness({ markDispatchStarted: false });

    await subject.processor.execute({
      jobId: job.jobId,
      environment: job.environment,
    });

    expect(subject.execute).toHaveBeenCalledTimes(1);
    expect(subject.finalize).not.toHaveBeenCalled();
    expect(subject.release).toHaveBeenCalledTimes(1);
  });

  it('suppresses metering and fails the job when atomic settlement fails', async () => {
    const subject = harness({
      succeedError: new Error('Settlement write failed'),
    });

    await subject.processor.execute({
      jobId: job.jobId,
      environment: job.environment,
    });

    expect(subject.repository.succeed).toHaveBeenCalledTimes(1);
    expect(subject.recordOutcome).toHaveBeenCalledTimes(1);
    expect(subject.recordOutcome).toHaveBeenCalledWith('failed', 1);
    expect(subject.finalize).not.toHaveBeenCalled();
    expect(subject.repository.fail).toHaveBeenCalledWith(
      expect.objectContaining({
        jobId: job.jobId,
        error: expect.objectContaining({
          code: 'INTERNAL_ERROR',
        }) as unknown as SpeakingGradingJobError,
      }),
    );
  });
});
