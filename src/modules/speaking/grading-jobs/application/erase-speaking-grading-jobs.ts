import type { SpeakingGradingJobRepositoryPort } from './speaking-grading-job.port';

export class EraseSpeakingGradingJobs {
  constructor(
    private readonly repository: Pick<
      SpeakingGradingJobRepositoryPort,
      'countLiveByEndUser' | 'eraseByEndUser'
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

  async countLive(input: {
    readonly organizationId: string;
    readonly endUserId: string;
  }): Promise<number> {
    return this.repository.countLiveByEndUser(input);
  }
}
