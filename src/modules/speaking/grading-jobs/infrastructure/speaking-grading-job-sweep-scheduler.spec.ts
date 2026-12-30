import { getMetrics } from '@/common/observability/metrics/metrics';
import { SPEAKING_GRADING_JOB_POLICY } from '@/modules/speaking/grading-jobs/application/speaking-grading-job.policy';
import { SpeakingGradingJobSweep } from '@/modules/speaking/grading-jobs/application/speaking-grading-job.sweep';
import { SpeakingGradingJobSweepScheduler } from './speaking-grading-job-sweep-scheduler';

describe('SpeakingGradingJobSweepScheduler', () => {
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('staggers its first sweep, re-arms each sweep with a jittered delay, and cancels the timer on shutdown', async () => {
    jest.useFakeTimers();
    jest
      .spyOn(Math, 'random')
      .mockReturnValueOnce(0.25)
      .mockReturnValueOnce(0.75)
      .mockReturnValue(0.5);
    const run = jest.fn(async (_now: Date) => ({
      staleQueuedEnqueued: 0,
      expiredLeasesEnqueued: 0,
      interrupted: 0,
      expired: 0,
      sandboxReservationsReleased: 0,
      quotaReservationsReleased: 0,
      deleted: 0,
      failedSteps: [],
    }));
    const scheduler = new SpeakingGradingJobSweepScheduler(
      { run },
      () => new Date('2026-11-08T01:00:00.000Z'),
      10_000,
    );
    scheduler.onModuleInit();

    await jest.advanceTimersByTimeAsync(2_499);
    expect(run).toHaveBeenCalledTimes(0);
    await jest.advanceTimersByTimeAsync(1);
    expect(run).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(10_499);
    expect(run).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(1);
    expect(run).toHaveBeenCalledTimes(2);

    await scheduler.onApplicationShutdown();
    expect(jest.getTimerCount()).toBe(0);
  });

  it('runs within the policy interval and stops scheduling on shutdown', async () => {
    jest.useFakeTimers();
    jest.spyOn(Math, 'random').mockReturnValue(0.5);
    const now = new Date('2026-11-08T01:00:00.000Z');
    const run = jest.fn(async (_now: Date) => ({
      staleQueuedEnqueued: 0,
      expiredLeasesEnqueued: 0,
      interrupted: 0,
      expired: 0,
      sandboxReservationsReleased: 0,
      quotaReservationsReleased: 0,
      deleted: 0,
      failedSteps: [],
    }));
    const scheduler = new SpeakingGradingJobSweepScheduler({ run }, () => now);
    scheduler.onModuleInit();

    await jest.advanceTimersByTimeAsync(
      SPEAKING_GRADING_JOB_POLICY.sweepIntervalMs,
    );
    expect(run).toHaveBeenCalledTimes(1);
    expect(run).toHaveBeenCalledWith(now);

    await scheduler.onApplicationShutdown();
    await jest.advanceTimersByTimeAsync(
      SPEAKING_GRADING_JOB_POLICY.sweepIntervalMs,
    );
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('does not start another pass while one is still running', async () => {
    jest.useFakeTimers();
    jest.spyOn(Math, 'random').mockReturnValue(0.5);
    let finishFirstPass: (() => void) | undefined;
    const run = jest.fn(async (_now: Date) => {
      if (run.mock.calls.length === 1) {
        await new Promise<void>((resolve) => {
          finishFirstPass = resolve;
        });
      }
      return {
        staleQueuedEnqueued: 0,
        expiredLeasesEnqueued: 0,
        interrupted: 0,
        expired: 0,
        sandboxReservationsReleased: 0,
        quotaReservationsReleased: 0,
        deleted: 0,
        failedSteps: [],
      };
    });
    const scheduler = new SpeakingGradingJobSweepScheduler(
      { run },
      () => new Date('2026-11-08T01:00:00.000Z'),
      10_000,
    );
    scheduler.onModuleInit();

    await jest.advanceTimersByTimeAsync(10_000);
    expect(run).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(10_000);
    expect(run).toHaveBeenCalledTimes(1);

    finishFirstPass?.();
    await jest.advanceTimersByTimeAsync(10_000);
    expect(run).toHaveBeenCalledTimes(2);

    await scheduler.onApplicationShutdown();
  });

  it('waits for an active pass before shutdown completes', async () => {
    jest.useFakeTimers();
    jest.spyOn(Math, 'random').mockReturnValue(0.5);
    let finishPass: (() => void) | undefined;
    const run = jest.fn(async (_now: Date) => {
      await new Promise<void>((resolve) => {
        finishPass = resolve;
      });
      return {
        staleQueuedEnqueued: 0,
        expiredLeasesEnqueued: 0,
        interrupted: 0,
        expired: 0,
        sandboxReservationsReleased: 0,
        quotaReservationsReleased: 0,
        deleted: 0,
        failedSteps: [],
      };
    });
    const scheduler = new SpeakingGradingJobSweepScheduler(
      { run },
      () => new Date('2026-11-08T01:00:00.000Z'),
    );
    scheduler.onModuleInit();
    await jest.advanceTimersByTimeAsync(
      SPEAKING_GRADING_JOB_POLICY.sweepIntervalMs,
    );

    let shutdownFinished = false;
    const shutdown = scheduler
      .onApplicationShutdown()
      .then(() => (shutdownFinished = true));
    await Promise.resolve();
    expect(shutdownFinished).toBe(false);
    finishPass?.();
    await shutdown;
    expect(shutdownFinished).toBe(true);
  });

  it('records returned failed steps and clears stale state after a successful pass', async () => {
    jest.useFakeTimers();
    jest.spyOn(Math, 'random').mockReturnValue(0.5);
    let includeStaleJob = true;
    let failRepository = true;
    const repository = {
      listStaleQueued: jest.fn(async () => {
        if (!includeStaleJob) return [];
        includeStaleJob = false;
        return [{ jobId: 'sgj_test', environment: 'production' as const }];
      }),
      releaseExpiredLeases: jest.fn(async () => {
        if (failRepository) {
          failRepository = false;
          throw new Error('repository unavailable');
        }
        return [];
      }),
      interruptStaleDispatches: jest.fn(async () => []),
      expireQueued: jest.fn(async () => []),
      releaseSettledQuotaReservations: jest.fn(async () => 0),
      deleteCreatedBefore: jest.fn(async () => 0),
    };
    const sweep = new SpeakingGradingJobSweep(
      repository,
      {
        enqueue: async () => {
          throw new Error('queue unavailable');
        },
      },
      { release: async () => undefined },
    );
    const before = await getMetrics();
    const partialFailuresBefore = Number(
      before.match(
        /aihub_speaking_grading_job_sweep_passes_total\{outcome="partial_failure"\} (\d+)/,
      )?.[1] ?? 0,
    );
    const successesBefore = Number(
      before.match(
        /aihub_speaking_grading_job_sweep_passes_total\{outcome="success"\} (\d+)/,
      )?.[1] ?? 0,
    );
    const scheduler = new SpeakingGradingJobSweepScheduler(
      sweep,
      () => new Date('2026-11-08T01:00:00.000Z'),
      10_000,
    );
    scheduler.onModuleInit();

    await jest.advanceTimersByTimeAsync(10_000);
    const failedPayload = await getMetrics();
    expect(failedPayload).toContain(
      `aihub_speaking_grading_job_sweep_passes_total{outcome="partial_failure"} ${partialFailuresBefore + 1}`,
    );
    expect(failedPayload).toMatch(
      /aihub_speaking_grading_job_sweep_failed_steps_total\{step="staleQueuedEnqueue"\} [1-9]\d*/,
    );
    expect(failedPayload).toMatch(
      /aihub_speaking_grading_job_sweep_failed_steps_total\{step="releaseExpiredLeases"\} [1-9]\d*/,
    );
    expect(repository.listStaleQueued).toHaveBeenCalledTimes(1);
    expect(repository.releaseExpiredLeases).toHaveBeenCalledTimes(1);

    await jest.advanceTimersByTimeAsync(10_000);
    const recoveredPayload = await getMetrics();
    expect(recoveredPayload).toContain(
      `aihub_speaking_grading_job_sweep_passes_total{outcome="success"} ${successesBefore + 1}`,
    );
    expect(recoveredPayload).toContain(
      'aihub_speaking_grading_job_sweep_never_succeeded 0',
    );
    expect(recoveredPayload).toMatch(
      /aihub_speaking_grading_job_sweep_last_success_timestamp_seconds [1-9]\d*(?:\.\d+)?/,
    );
    expect(repository.releaseExpiredLeases).toHaveBeenCalledTimes(2);

    await scheduler.onApplicationShutdown();
  });

  it('records a rejected sweep pass separately from returned failed steps', async () => {
    jest.useFakeTimers();
    jest.spyOn(Math, 'random').mockReturnValue(0.5);
    const before = await getMetrics();
    const rejectedBefore = Number(
      before.match(
        /aihub_speaking_grading_job_sweep_passes_total\{outcome="rejected"\} (\d+)/,
      )?.[1] ?? 0,
    );
    const scheduler = new SpeakingGradingJobSweepScheduler(
      {
        run: async () => {
          throw new Error('sweep failed');
        },
      },
      () => new Date('2026-11-08T01:00:00.000Z'),
      10_000,
    );
    scheduler.onModuleInit();

    await jest.advanceTimersByTimeAsync(10_000);
    expect(await getMetrics()).toContain(
      `aihub_speaking_grading_job_sweep_passes_total{outcome="rejected"} ${rejectedBefore + 1}`,
    );

    await scheduler.onApplicationShutdown();
  });
});
