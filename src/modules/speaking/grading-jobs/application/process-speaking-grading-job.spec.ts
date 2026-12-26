import { AppError } from '@/common/errors/app-error';
import type { ErrorCode } from '@/common/errors/error-code';
import { getMetrics } from '@/common/observability/metrics/metrics';
import { OperationSuspensionRefusalError } from '@/modules/gateway/public/graded-pipeline';
import {
  NOW,
  asset,
  dispatchMetrics,
  harness,
  job,
} from '../../../../../test/support/speaking/process-speaking-grading-job.spec-support';
import { SPEAKING_GRADING_JOB_POLICY } from './speaking-grading-job.policy';

describe('ProcessSpeakingGradingJob', () => {
  it('processes the job the fair claim returned', async () => {
    const subject = harness();

    await subject.processor.execute({ environment: job.environment });

    expect(subject.audioRepository.findUpload).toHaveBeenCalledWith(
      expect.objectContaining({
        assetId: job.audioAssetId,
        organizationId: job.organizationId,
        endUserId: job.endUserId,
      }),
    );
  });

  it('keeps a suspended job queued with the same ID and delayed retry', async () => {
    const subject = harness({ suspended: true });

    await subject.processor.execute({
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

  const refused = (code: ErrorCode) =>
    new AppError({ code, message: 'refused', retryable: true });

  it.each<[string, AppError]>([
    ['a suspended operation', new OperationSuspensionRefusalError('suspended')],
    ['a full AI Service', refused('AI_SERVICE_UNAVAILABLE')],
    ['an exceeded fair share', refused('CONCURRENCY_LIMIT')],
    ['an overloaded process', refused('SERVICE_OVERLOADED')],
    [
      'the recovery ramp gate',
      new AppError({
        code: 'AI_SERVICE_UNAVAILABLE',
        message: 'AI service is temporarily unavailable',
        retryable: true,
        retryAfterMs: 1_500,
        localRefusal: true,
        diagnostic: 'ai_service:recovery_ramp_refused',
      }),
    ],
  ])(
    'returns a job refused for %s to the queue without metering',
    async (_reason, refusal) => {
      const subject = harness({ refusal });

      await subject.processor.execute({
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
    },
  );
  it('defers a recovery-ramp refusal without a dispatch mark or model attempt and keeps the original queue expiry', async () => {
    const rampRefusal = new AppError({
      code: 'AI_SERVICE_UNAVAILABLE',
      message: 'AI service is temporarily unavailable',
      retryable: true,
      retryAfterMs: 1_500,
      localRefusal: true,
      diagnostic: 'ai_service:recovery_ramp_refused',
    });
    const subject = harness({ refusal: rampRefusal });
    const telemetryBefore = await dispatchMetrics('downstream_error');

    await subject.processor.execute({ environment: job.environment });
    await subject.processor.execute({ environment: job.environment });

    expect(subject.repository.markDispatchStarted).not.toHaveBeenCalled();
    expect(subject.repository.returnToQueue).toHaveBeenCalledTimes(2);
    expect(subject.queue.enqueue).toHaveBeenCalledTimes(2);
    expect(subject.queue.enqueue).toHaveBeenCalledWith({
      jobId: job.jobId,
      environment: job.environment,
      delayMs: SPEAKING_GRADING_JOB_POLICY.permitRetryDelayMs,
    });
    expect(subject.repository.fail).not.toHaveBeenCalled();
    expect(subject.finalize).not.toHaveBeenCalled();
    expect(subject.sandboxRelease).not.toHaveBeenCalled();
    expect(subject.recordOutcome).not.toHaveBeenCalled();
    expect(await dispatchMetrics('downstream_error')).toEqual(telemetryBefore);
    // Every deferral re-claims against the job's original creation time, so a
    // refusal never extends the 15-minute queue deadline.
    const expectedExpireBefore = new Date(
      NOW.getTime() - SPEAKING_GRADING_JOB_POLICY.queueExpiryMs,
    );
    expect(subject.repository.claimNext).toHaveBeenCalledTimes(2);
    for (const [claim] of subject.repository.claimNext.mock.calls) {
      expect(claim.expireBefore).toEqual(expectedExpireBefore);
    }
  });

  it('keeps a recovery refusal that follows the dispatch mark a post-dispatch failure, not a deferral', async () => {
    const subject = harness({
      dispatchError: new AppError({
        code: 'AI_SERVICE_UNAVAILABLE',
        message: 'AI service is temporarily unavailable',
        retryable: true,
        retryAfterMs: 1_500,
        localRefusal: true,
        diagnostic: 'ai_service:recovery_ramp_refused',
      }),
    });

    await subject.processor.execute({ environment: job.environment });

    expect(subject.repository.markDispatchStarted).toHaveBeenCalledWith(
      job.jobId,
      NOW,
    );
    expect(subject.repository.returnToQueue).not.toHaveBeenCalled();
    expect(subject.queue.enqueue).not.toHaveBeenCalled();
    expect(subject.finalize).toHaveBeenCalledWith(
      expect.objectContaining({
        modelCalled: true,
        outcome: 'downstream_error',
      }),
    );
    expect(subject.repository.fail).toHaveBeenCalled();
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
      environment: job.environment,
    });

    expect(await dispatchMetrics('downstream_error')).toEqual(before);
  });
  it('skips a duplicate delivery when the conditional claim loses', async () => {
    const subject = harness({ claimed: null });

    await subject.processor.execute({
      environment: job.environment,
    });

    expect(subject.concurrencyLimiter.acquire).not.toHaveBeenCalled();
    expect(subject.execute).not.toHaveBeenCalled();
    expect(subject.finalize).not.toHaveBeenCalled();
  });

  it('returns the claim to queued without a wake-up when no Concurrency permit is available', async () => {
    const subject = harness({ permit: 'denied' });

    await subject.processor.execute({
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
    expect(subject.queue.enqueue).not.toHaveBeenCalled();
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
      environment: job.environment,
    });

    expect(subject.recordMetrics.recordDuration).toHaveBeenCalledWith({
      environment: 'sandbox',
      seconds: 2,
    });
  });
});
