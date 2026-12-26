import { AIHUB_ENVIRONMENT } from '@/common/request-context/aihub-environment';
import type { MeteringStatus } from '@/modules/metering/public/metering-finalizer';

import type { SpeakingGradingJob } from './speaking-grading-job';
import type { SpeakingGradingJobRepositoryPort } from './speaking-grading-job.port';

/**
 * Finalizes a succeeded job's meter and clears its quota reservation.
 *
 * A quota-tracked Production job settles under the Organization lock. The lock
 * can fail before the callback runs; metering must still record the attempt, so
 * a failure that skipped it meters outside the lock. A failure after it is left
 * to the sweep. Sandbox and quota-untracked jobs keep the best-effort release.
 */
export async function settleSuccessfulSpeakingJob(input: {
  readonly job: SpeakingGradingJob;
  readonly repository: Pick<
    SpeakingGradingJobRepositoryPort,
    'releaseQuotaReservation' | 'settleQuotaReservation'
  >;
  readonly finalize: () => Promise<MeteringStatus | undefined>;
}): Promise<void> {
  const { job, repository } = input;
  if (job.environment === AIHUB_ENVIRONMENT.production && job.quotaTracked) {
    let settlementStarted = false;
    const settle = async (): Promise<MeteringStatus | undefined> => {
      settlementStarted = true;
      return input.finalize();
    };
    await repository
      .settleQuotaReservation({
        jobId: job.jobId,
        organizationId: job.organizationId,
        settle,
      })
      .catch(async () => {
        if (!settlementStarted) await input.finalize();
      });
    return;
  }
  await input.finalize();
  await repository.releaseQuotaReservation(job.jobId).catch(() => undefined);
}
