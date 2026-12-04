import type { SpeakingAudioEnvironment } from '@/modules/speaking/domain/speaking-audio-asset';
import type { SpeakingGradingJobError } from './speaking-grading-job';
import type { SpeakingGradingJobOrganizationClass } from './speaking-grading-job.port';

/** Whether another job may use the Organization's monthly request quota. */
export function hasSpeakingJobInFlightRoom(
  inFlight: number,
  monthlyQuota: number,
  monthlyUsage = 0,
): boolean {
  return monthlyUsage + inFlight < monthlyQuota;
}

export function speakingGradingJobOrganizationClass(
  environment: SpeakingAudioEnvironment,
  selfServeOrganization: boolean,
): SpeakingGradingJobOrganizationClass {
  if (environment === 'sandbox') return 'sandbox';
  return selfServeOrganization ? 'self_serve' : 'provisioned';
}

export const SPEAKING_GRADING_JOB_EXPIRED: SpeakingGradingJobError = {
  code: 'JOB_EXPIRED',
  message: 'Speaking grading job expired before dispatch',
  retryable: true,
};

/** Timing policy for Speaking grading jobs (ADR-0159 decision 6). */
export const SPEAKING_GRADING_JOB_POLICY = {
  /** How often the sweep runs. */
  sweepIntervalMs: 30_000,
  /** A job still `queued` this long after creation is re-enqueued. */
  reenqueueAfterMs: 60_000,
  /** A job still `queued` this long after creation ends `JOB_EXPIRED`. */
  queueExpiryMs: 15 * 60_000,
  /** How long a worker's claim holds before the sweep may return the job to `queued`. */
  claimLeaseMs: 2 * 60_000,
  /**
   * A dispatched job still `running` this long after its dispatch mark ends
   * `DISPATCH_INTERRUPTED`: the 300-second question-grading deadline plus margin.
   */
  dispatchInterruptedAfterMs: 6 * 60_000,
  /**
   * A `succeeded` job still holding its quota reservation this long after
   * completion is released by the sweep: the metering handoff either finished or
   * was lost, and the reservation must not block the Organization's quota.
   */
  quotaReservationReleaseAfterMs: 2 * 60_000,
  /** Delay before a worker that found no Concurrency permit retries. */
  permitRetryDelayMs: 5_000,
  /** Jobs and their results are deleted this long after creation. */
  retentionMs: 30 * 24 * 60 * 60_000,
  /** Upper bound of rows one sweep step reads. */
  sweepBatchSize: 100,
} as const;
