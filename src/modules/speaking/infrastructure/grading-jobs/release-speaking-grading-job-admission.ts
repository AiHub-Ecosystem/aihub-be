import type { SpeakingGradingJobAdmissionRelease } from '@/modules/speaking/application/grading-jobs/speaking-grading-job.port';

/**
 * Gives back what admission spent outside Postgres, on every path where the
 * job row did not commit (holding order: spend, then commit, then compensate).
 * A failed release is swallowed: the caller must see why it was refused.
 */
export async function releaseSpeakingGradingJobAdmission(
  release: SpeakingGradingJobAdmissionRelease | undefined,
): Promise<void> {
  try {
    await release?.();
  } catch {
    // A compensation failure cannot replace the reason the submission was refused.
  }
}
