import type { ErasureSubject } from '@/modules/privacy/public/erasure-subject';
import type { SpeakingGradingJobRepositoryPort } from './speaking-grading-job.port';

export class EraseSpeakingGradingJobs {
  constructor(
    private readonly repository: Pick<
      SpeakingGradingJobRepositoryPort,
      'countByEndUser' | 'countLiveByEndUser' | 'eraseByEndUser'
    >,
  ) {}

  async execute(
    input: {
      readonly organizationId: string;
      readonly endUserId: string;
    },
    limit: number,
  ): Promise<number> {
    return this.repository.eraseByEndUser(input, limit);
  }

  /** Jobs left for a later batch. */
  async countRemaining(input: ErasureSubject): Promise<number> {
    return this.repository.countByEndUser(input);
  }

  async countLive(input: ErasureSubject): Promise<number> {
    return this.repository.countLiveByEndUser(input);
  }
}
