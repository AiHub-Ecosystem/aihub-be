import { AppError } from '@/common/errors/app-error';
import {
  NOW,
  asset,
  expectExpiredAssetCleanup,
  harness,
  job,
  soonExpiringAsset,
} from '../../../../../test/support/speaking/process-speaking-grading-job.spec-support';
import type { SpeakingGradingJobWithOrganizationClass } from './speaking-grading-job.port';

describe('ProcessSpeakingGradingJob', () => {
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
      environment: job.environment,
    });

    expectExpiredAssetCleanup(subject);
    expect(subject.repository.fail).toHaveBeenCalled();
  });
});
