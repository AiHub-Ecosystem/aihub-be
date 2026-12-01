import type { OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { Counter, Gauge } from '@prometheus-io/client';

import { registry } from '@/common/observability/metrics/metrics';
import { Singleflight } from '@/common/singleflight';
import type {
  RecordSpeakingGradingJobOutcome,
  SpeakingGradingJobRepositoryPort,
} from '@/modules/speaking/application/grading-jobs/speaking-grading-job.port';

type QueueAgeSource = Pick<
  SpeakingGradingJobRepositoryPort,
  'oldestQueuedCreatedAt'
>;

const queueEnvironments = ['production', 'sandbox'] as const;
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
