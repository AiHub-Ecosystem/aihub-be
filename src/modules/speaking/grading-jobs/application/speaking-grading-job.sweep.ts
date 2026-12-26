import { AIHUB_ENVIRONMENT } from '@/common/request-context/aihub-environment';
import type { SandboxDispatchBudgetPort } from '@/modules/gateway/public/sandbox-dispatch-budget';
import {
  SPEAKING_GRADING_JOB_ERRORS,
  type SpeakingGradingJob,
  type SpeakingGradingJobError,
} from './speaking-grading-job';
import {
  SPEAKING_GRADING_JOB_EXPIRED,
  SPEAKING_GRADING_JOB_POLICY,
} from './speaking-grading-job.policy';
import {
  type RecordSpeakingGradingJobOutcome,
  type SpeakingGradingJobMetricsPort,
  type SpeakingGradingJobOrganizationClass,
  type SpeakingGradingJobQueuePort,
  type SpeakingGradingJobRepositoryPort,
  observeSpeakingGradingJobOutcome,
} from './speaking-grading-job.port';

const DISPATCH_INTERRUPTED: SpeakingGradingJobError = {
  code: 'DISPATCH_INTERRUPTED',
  message: 'Speaking grading dispatch was interrupted',
  retryable: SPEAKING_GRADING_JOB_ERRORS.DISPATCH_INTERRUPTED.retryable,
};

export interface SpeakingGradingJobSweepSummary {
  readonly staleQueuedEnqueued: number;
  readonly expiredLeasesEnqueued: number;
  readonly interrupted: number;
  readonly expired: number;
  readonly sandboxReservationsReleased: number;
  readonly quotaReservationsReleased: number;
  readonly deleted: number;
  readonly failedSteps: readonly string[];
}

/** Reconciles durable job state; each step is isolated so one store failure cannot stall the rest. */
export class SpeakingGradingJobSweep {
  constructor(
    private readonly repository: Pick<
      SpeakingGradingJobRepositoryPort,
      | 'listStaleQueued'
      | 'releaseExpiredLeases'
      | 'interruptStaleDispatches'
      | 'expireQueued'
      | 'releaseSettledQuotaReservations'
      | 'deleteCreatedBefore'
    >,
    private readonly queue: Pick<SpeakingGradingJobQueuePort, 'enqueue'>,
    private readonly sandboxBudget: Pick<SandboxDispatchBudgetPort, 'release'>,
    private readonly recordOutcome?: RecordSpeakingGradingJobOutcome,
    private readonly recordMetrics?: SpeakingGradingJobMetricsPort,
  ) {}

  async run(now: Date): Promise<SpeakingGradingJobSweepSummary> {
    const failedSteps: string[] = [];
    let staleQueuedEnqueued = 0;
    let expiredLeasesEnqueued = 0;
    let interrupted = 0;
    let expired = 0;
    let sandboxReservationsReleased = 0;
    let quotaReservationsReleased = 0;
    let deleted = 0;

    await this.step(failedSteps, 'staleQueued', async () => {
      const jobs = await this.repository.listStaleQueued({
        createdBefore: new Date(
          now.getTime() - SPEAKING_GRADING_JOB_POLICY.reenqueueAfterMs,
        ),
        limit: SPEAKING_GRADING_JOB_POLICY.sweepBatchSize,
      });
      staleQueuedEnqueued = await this.enqueueEach(
        jobs,
        failedSteps,
        'staleQueuedEnqueue',
      );
    });

    await this.step(failedSteps, 'releaseExpiredLeases', async () => {
      const jobs = await this.repository.releaseExpiredLeases(now);
      expiredLeasesEnqueued = await this.enqueueEach(
        jobs,
        failedSteps,
        'expiredLeaseEnqueue',
      );
    });

    await this.step(failedSteps, 'interruptStaleDispatches', async () => {
      const jobs = await this.repository.interruptStaleDispatches({
        startedBefore: new Date(
          now.getTime() -
            SPEAKING_GRADING_JOB_POLICY.dispatchInterruptedAfterMs,
        ),
        error: DISPATCH_INTERRUPTED,
        completedAt: now,
      });
      interrupted = jobs.length;
      observeSpeakingGradingJobOutcome(
        this.recordOutcome,
        'failed',
        interrupted,
      );
    });

    await this.step(failedSteps, 'expireQueued', async () => {
      const jobs = await this.repository.expireQueued({
        createdBefore: new Date(
          now.getTime() - SPEAKING_GRADING_JOB_POLICY.queueExpiryMs,
        ),
        error: SPEAKING_GRADING_JOB_EXPIRED,
        completedAt: now,
      });
      expired = jobs.length;
      observeSpeakingGradingJobOutcome(this.recordOutcome, 'failed', expired);
      const expiredByLabels = new Map<
        string,
        {
          readonly environment: SpeakingGradingJob['environment'];
          readonly organizationClass: SpeakingGradingJobOrganizationClass;
          count: number;
        }
      >();
      for (const job of jobs) {
        const organizationClass = job.organizationClass;
        const key = `${job.environment}:${organizationClass}`;
        const count = expiredByLabels.get(key);
        if (count === undefined) {
          expiredByLabels.set(key, {
            environment: job.environment,
            organizationClass,
            count: 1,
          });
        } else {
          count.count += 1;
        }
        if (job.environment !== AIHUB_ENVIRONMENT.sandbox) continue;
        try {
          await this.sandboxBudget.release(job.organizationId, job.jobId);
          sandboxReservationsReleased += 1;
        } catch {
          failedSteps.push('releaseExpiredSandboxReservation');
        }
      }
      for (const {
        environment,
        organizationClass,
        count,
      } of expiredByLabels.values()) {
        try {
          this.recordMetrics?.recordExpired({
            environment,
            organizationClass,
            count,
          });
        } catch {
          // Metrics cannot interrupt sweep recovery.
        }
      }
    });

    await this.step(
      failedSteps,
      'releaseSettledQuotaReservations',
      async () => {
        quotaReservationsReleased =
          await this.repository.releaseSettledQuotaReservations(
            new Date(
              now.getTime() -
                SPEAKING_GRADING_JOB_POLICY.quotaReservationReleaseAfterMs,
            ),
          );
      },
    );

    await this.step(failedSteps, 'deleteCreatedBefore', async () => {
      deleted = await this.repository.deleteCreatedBefore(
        new Date(now.getTime() - SPEAKING_GRADING_JOB_POLICY.retentionMs),
      );
    });

    return {
      staleQueuedEnqueued,
      expiredLeasesEnqueued,
      interrupted,
      expired,
      sandboxReservationsReleased,
      quotaReservationsReleased,
      deleted,
      failedSteps: [...new Set(failedSteps)],
    };
  }

  private async enqueueEach(
    jobs: readonly {
      readonly jobId: string;
      readonly environment: SpeakingGradingJob['environment'];
    }[],
    failedSteps: string[],
    failureName: string,
  ): Promise<number> {
    let enqueued = 0;
    let failed = false;
    for (const job of jobs) {
      try {
        await this.queue.enqueue({
          jobId: job.jobId,
          environment: job.environment,
        });
        enqueued += 1;
      } catch {
        failed = true;
      }
    }
    if (failed) failedSteps.push(failureName);
    return enqueued;
  }

  private async step(
    failedSteps: string[],
    name: string,
    run: () => Promise<void>,
  ): Promise<void> {
    try {
      await run();
    } catch {
      failedSteps.push(name);
    }
  }
}
