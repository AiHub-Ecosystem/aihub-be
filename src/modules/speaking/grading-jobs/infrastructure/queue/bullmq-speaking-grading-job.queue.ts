import type { OnApplicationShutdown } from '@nestjs/common';
import { Queue } from 'bullmq';

import type { SpeakingAudioEnvironment } from '@/modules/speaking/audio/domain/speaking-audio-asset';
import type { SpeakingGradingJobQueuePort } from '@/modules/speaking/grading-jobs/application/speaking-grading-job.port';

export const SPEAKING_GRADING_JOB_QUEUE_NAMES = {
  production: 'aihub-speaking-grading-production',
  sandbox: 'aihub-speaking-grading-sandbox',
} as const;

export class BullmqSpeakingGradingJobQueue
  implements SpeakingGradingJobQueuePort, OnApplicationShutdown
{
  private readonly queues: Record<
    SpeakingAudioEnvironment,
    Queue<{ jobId: string }>
  >;

  constructor(redisUrl: string) {
    const connection = {
      url: redisUrl,
      maxRetriesPerRequest: 1,
      enableOfflineQueue: false,
    };
    this.queues = {
      production: new Queue(SPEAKING_GRADING_JOB_QUEUE_NAMES.production, {
        connection,
      }),
      sandbox: new Queue(SPEAKING_GRADING_JOB_QUEUE_NAMES.sandbox, {
        connection,
      }),
    };
  }

  async enqueue(input: {
    readonly jobId: string;
    readonly environment: SpeakingAudioEnvironment;
    readonly delayMs?: number;
  }): Promise<void> {
    // A delayed reschedule (permit denied) can be enqueued while the BullMQ
    // job carrying the same durable id is still active, so it must not set a
    // custom job id: BullMQ would dedupe against the active job and silently
    // drop the retry. The payload still names the job, but the consumer treats
    // the message as a wake-up and claims the next fair job from Postgres.
    await this.queues[input.environment].add(
      'grade',
      { jobId: input.jobId },
      {
        attempts: 1,
        removeOnComplete: true,
        removeOnFail: true,
        ...(input.delayMs === undefined
          ? { jobId: input.jobId }
          : { delay: input.delayMs }),
      },
    );
  }

  async close(): Promise<void> {
    await Promise.all(
      Object.values(this.queues).map(async (queue) => queue.close()),
    );
  }

  async onApplicationShutdown(): Promise<void> {
    return this.close();
  }
}
