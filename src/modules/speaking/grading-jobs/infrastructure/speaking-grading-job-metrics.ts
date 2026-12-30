import type { OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { Counter, Gauge, Histogram } from '@prometheus-io/client';

import { Singleflight } from '@/common/cache/singleflight';
import { registry } from '@/common/observability/metrics/metrics';
import { SPEAKING_GRADING_JOB_POLICY } from '@/modules/speaking/grading-jobs/application/speaking-grading-job.policy';
import type {
  RecordSpeakingGradingJobOutcome,
  SpeakingGradingJobMetricsPort,
  SpeakingGradingJobRepositoryPort,
} from '@/modules/speaking/grading-jobs/application/speaking-grading-job.port';

type QueueAgeSource = Pick<
  SpeakingGradingJobRepositoryPort,
  'oldestQueuedCreatedAt'
>;

const queueEnvironments = ['production', 'sandbox'] as const;
const organizationClasses = ['self_serve', 'provisioned', 'sandbox'] as const;
const queueScrapes = new Singleflight<QueueAgeSource, void>();
let queueAgeSource: QueueAgeSource | undefined;

const oldestQueueAge = new Gauge({
  name: 'aihub_speaking_grading_job_oldest_queued_age_seconds',
  help: 'Age of the oldest durable queued Speaking grading job per Environment.',
  labelNames: ['queue_environment'],
  registers: [registry],
  collect(): Promise<void> | undefined {
    const source = queueAgeSource;
    if (source === undefined) return;
    return queueScrapes.run(source, async () => {
      try {
        const oldest = await source.oldestQueuedCreatedAt();
        if (source !== queueAgeSource) return;
        const now = Date.now();
        for (const environment of queueEnvironments) {
          const createdAt = oldest[environment]?.getTime() ?? now;
          this.set(
            { queue_environment: environment },
            Math.max(0, now - createdAt) / 1_000,
          );
        }
      } catch {
        if (source === queueAgeSource) this.reset();
      }
    });
  },
});

export class SpeakingGradingJobQueueAgeRegistrar
  implements OnModuleInit, OnModuleDestroy
{
  constructor(private readonly repository: QueueAgeSource) {}

  onModuleInit(): void {
    queueAgeSource = this.repository;
  }

  onModuleDestroy(): void {
    if (queueAgeSource !== this.repository) return;
    queueAgeSource = undefined;
    oldestQueueAge.reset();
  }
}

const jobOutcomes = new Counter({
  name: 'aihub_speaking_grading_job_outcomes_total',
  help: 'Speaking grading jobs reaching a committed terminal status.',
  labelNames: ['outcome'],
  registers: [registry],
});

for (const outcome of ['succeeded', 'failed'] as const) {
  jobOutcomes.inc({ outcome }, 0);
}

export const recordSpeakingGradingJobOutcome: RecordSpeakingGradingJobOutcome =
  (outcome, count) => {
    if (count > 0) jobOutcomes.inc({ outcome }, count);
  };

export type SpeakingGradingJobSweepOutcome =
  | 'success'
  | 'partial_failure'
  | 'rejected';

const speakingGradingJobSweepSteps = [
  'staleQueued',
  'staleQueuedEnqueue',
  'releaseExpiredLeases',
  'expiredLeaseEnqueue',
  'interruptStaleDispatches',
  'expireQueued',
  'releaseExpiredSandboxReservation',
  'releaseSettledQuotaReservations',
  'deleteCreatedBefore',
  'other',
] as const;

type SpeakingGradingJobSweepStep =
  (typeof speakingGradingJobSweepSteps)[number];

const sweepPasses = new Counter({
  name: 'aihub_speaking_grading_job_sweep_passes_total',
  help: 'Speaking grading job sweep passes by bounded outcome.',
  labelNames: ['outcome'],
  registers: [registry],
});

const sweepFailedSteps = new Counter({
  name: 'aihub_speaking_grading_job_sweep_failed_steps_total',
  help: 'Speaking grading job sweep steps that returned or threw a failure.',
  labelNames: ['step'],
  registers: [registry],
});

const sweepLastSuccess = new Gauge({
  name: 'aihub_speaking_grading_job_sweep_last_success_timestamp_seconds',
  help: 'Unix timestamp of the last fully successful Speaking grading job sweep.',
  registers: [registry],
});

const sweepNeverSucceeded = new Gauge({
  name: 'aihub_speaking_grading_job_sweep_never_succeeded',
  help: 'Whether this process has not yet completed a successful Speaking grading job sweep.',
  registers: [registry],
});

const sweepMaxAge = new Gauge({
  name: 'aihub_speaking_grading_job_sweep_max_age_seconds',
  help: 'Maximum allowed age for a successful Speaking grading job sweep.',
  registers: [registry],
});

for (const outcome of ['success', 'partial_failure', 'rejected'] as const) {
  sweepPasses.inc({ outcome }, 0);
}
for (const step of speakingGradingJobSweepSteps) {
  sweepFailedSteps.inc({ step }, 0);
}
sweepLastSuccess.set(0);
sweepNeverSucceeded.set(1);
sweepMaxAge.set((SPEAKING_GRADING_JOB_POLICY.sweepIntervalMs * 3) / 1_000);

function sweepStep(step: string): SpeakingGradingJobSweepStep {
  return (
    speakingGradingJobSweepSteps.find((candidate) => candidate === step) ??
    'other'
  );
}

export function recordSpeakingGradingJobSweepPass(
  outcome: SpeakingGradingJobSweepOutcome,
  failedSteps: readonly string[] = [],
): void {
  try {
    sweepPasses.inc({ outcome });
    for (const step of new Set(failedSteps)) {
      sweepFailedSteps.inc({ step: sweepStep(step) });
    }
    if (outcome === 'success') {
      sweepLastSuccess.set(Date.now() / 1_000);
      sweepNeverSucceeded.set(0);
    }
  } catch {
    // Metrics cannot interrupt durable job recovery.
  }
}

const queueWait = new Histogram({
  name: 'aihub_speaking_grading_job_queue_wait_seconds',
  help: 'Time from Speaking grading job creation to a permitted claim.',
  labelNames: ['queue_environment', 'organization_class'],
  buckets: [1, 5, 15, 30, 60, 120, 300, 600, 900],
  registers: [registry],
});

const jobDuration = new Histogram({
  name: 'aihub_speaking_grading_job_duration_seconds',
  help: 'Time from Speaking grading job claim to committed terminal status.',
  labelNames: ['queue_environment'],
  buckets: [15, 30, 60, 90, 120, 180, 240, 300, 600],
  registers: [registry],
});

const expiredJobs = new Counter({
  name: 'aihub_speaking_grading_job_expired_total',
  help: 'Speaking grading jobs ending with JOB_EXPIRED.',
  labelNames: ['queue_environment', 'organization_class'],
  registers: [registry],
});

const permitRefusals = new Counter({
  name: 'aihub_speaking_grading_job_permit_refusals_total',
  help: 'Speaking grading jobs returned to the queue after permit refusal.',
  labelNames: ['queue_environment'],
  registers: [registry],
});

for (const environment of queueEnvironments) {
  permitRefusals.inc({ queue_environment: environment }, 0);
  for (const organizationClass of organizationClasses) {
    expiredJobs.inc(
      { queue_environment: environment, organization_class: organizationClass },
      0,
    );
  }
}

export const recordSpeakingGradingJobMetrics: SpeakingGradingJobMetricsPort = {
  recordQueueWait: ({ environment, organizationClass, seconds }) => {
    queueWait.observe(
      {
        queue_environment: environment,
        organization_class: organizationClass,
      },
      Math.max(0, seconds),
    );
  },
  recordDuration: ({ environment, seconds }) => {
    jobDuration.observe(
      { queue_environment: environment },
      Math.max(0, seconds),
    );
  },
  recordExpired: ({ environment, organizationClass, count }) => {
    if (count > 0) {
      expiredJobs.inc(
        {
          queue_environment: environment,
          organization_class: organizationClass,
        },
        count,
      );
    }
  },
  recordPermitRefusal: ({ environment }) => {
    permitRefusals.inc({ queue_environment: environment }, 1);
  },
};
