import { AppError } from '@/common/errors/app-error';
import type { StoredMeteringEvidence } from '@/modules/metering/public/metering-finalizer';
import {
  NOW,
  harness,
  job,
  productionAsset,
  productionJob,
  questionResult,
} from '../../../../../test/support/speaking/process-speaking-grading-job.spec-support';

import type { SpeakingGradingJobError } from './speaking-grading-job';

describe('ProcessSpeakingGradingJob', () => {
  it('settles the captured provider result and finalizes metering once', async () => {
    const subject = harness({
      claimed: { ...productionJob, status: 'running' },
      audioAsset: productionAsset,
      advanceClockMs: 321,
    });

    await subject.processor.execute({
      environment: job.environment,
    });

    // oxlint-disable-next-line typescript/no-unnecessary-type-assertion -- narrows the matcher result so no-unsafe-assignment stays clean
    const meteringEvidence = expect.objectContaining({
      requestId: job.jobId,
      organizationId: job.organizationId,
      apiKeyId: job.apiKeyId,
      actorId: job.endUserId,
      operation: 'speaking.v2.question-grading',
      environment: productionJob.environment,
      outcome: 'success',
      httpStatus: 200,
      usage: { inputTokens: 10, outputTokens: 20, totalTokens: 30 },
      downstreamMs: 123,
      totalMs: 321,
      occurredAt: NOW.toISOString(),
      billingBasis: 'response',
      modelCalled: true,
      billableRequests: 1,
    }) as unknown as StoredMeteringEvidence;
    expect(subject.repository.succeed).toHaveBeenCalledWith({
      jobId: job.jobId,
      result: questionResult,
      completedAt: new Date(NOW.getTime() + 321),
      meteringEvidence,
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
      environment: job.environment,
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

  it('stores late evidence on a job the sweep already failed, without finalizing', async () => {
    const subject = harness({
      succeed: false,
      jobAfterSucceed: { ...job, status: 'failed' },
    });

    await subject.processor.execute({
      environment: job.environment,
    });

    expect(subject.finalize).not.toHaveBeenCalled();
    expect(subject.repository.releaseQuotaReservation).not.toHaveBeenCalled();
    // oxlint-disable-next-line typescript/no-unnecessary-type-assertion -- narrows the matcher result so no-unsafe-assignment stays clean
    const lateEvidence = expect.objectContaining({
      requestId: job.jobId,
      modelCalled: true,
      billableRequests: 0,
    }) as unknown as StoredMeteringEvidence;
    expect(subject.repository.recordLateMeteringEvidence).toHaveBeenCalledWith(
      expect.objectContaining({
        jobId: job.jobId,
        meteringEvidence: lateEvidence,
      }),
    );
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
        environment: job.environment,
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
      environment: job.environment,
    });

    expect(subject.repository.fail).toHaveBeenCalledWith(
      expect.objectContaining({
        jobId: job.jobId,
        // oxlint-disable-next-line typescript/no-unnecessary-type-assertion -- the matcher result needs the job error type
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
      environment: job.environment,
    });

    expect(subject.repository.succeed).toHaveBeenCalledTimes(1);
    expect(subject.recordOutcome).toHaveBeenCalledTimes(1);
    expect(subject.recordOutcome).toHaveBeenCalledWith('failed', 1);
    expect(subject.finalize).not.toHaveBeenCalled();
    expect(subject.repository.fail).toHaveBeenCalledWith(
      expect.objectContaining({
        jobId: job.jobId,
        // oxlint-disable-next-line typescript/no-unnecessary-type-assertion -- the matcher result needs the job error type
        error: expect.objectContaining({
          code: 'INTERNAL_ERROR',
        }) as unknown as SpeakingGradingJobError,
      }),
    );
  });
});
