import { type BeforeApplicationShutdown, Logger } from '@nestjs/common';
import { Worker } from 'bullmq';

import type { SpeakingAudioEnvironment } from '@/modules/speaking/audio/domain/speaking-audio-asset';

import { SPEAKING_GRADING_JOB_QUEUE_NAMES } from './bullmq-speaking-grading-job.queue';

export interface SpeakingGradingJobHandlerInput {
  readonly environment: SpeakingAudioEnvironment;
}

export type SpeakingGradingJobHandler = (
  input: SpeakingGradingJobHandlerInput,
) => Promise<void>;

export class BullmqSpeakingGradingJobConsumer
  implements BeforeApplicationShutdown
{
  private readonly logger = new Logger(BullmqSpeakingGradingJobConsumer.name);
  private readonly workers: readonly Worker<{ jobId: string }>[];

  constructor(
    redisUrl: string,
    handler: SpeakingGradingJobHandler,
    options: { readonly concurrency: number },
  ) {
    if (!Number.isSafeInteger(options.concurrency) || options.concurrency < 1) {
      throw new RangeError('Speaking grading job concurrency must be positive');
    }

    const connection = { url: redisUrl, maxRetriesPerRequest: null };
    this.workers = (['production', 'sandbox'] as const).map((environment) => {
      const worker = new Worker<{ jobId: string }>(
        SPEAKING_GRADING_JOB_QUEUE_NAMES[environment],
        async () => {
          try {
            await handler({ environment });
          } catch {
            this.logger.error(JSON.stringify({ code: 'job_handler_failed' }));
          }
        },
        {
          connection,
          concurrency: options.concurrency,
          maxStalledCount: 0,
        },
      );
      worker.on('error', () => {
        this.logger.error(JSON.stringify({ code: 'worker_error' }));
      });
      return worker;
    });
  }

  async close(): Promise<void> {
    await Promise.all(this.workers.map(async (worker) => worker.close()));
  }

  async beforeApplicationShutdown(): Promise<void> {
    await this.close();
  }
}
