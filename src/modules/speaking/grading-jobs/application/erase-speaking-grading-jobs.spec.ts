import { EraseSpeakingGradingJobs } from './erase-speaking-grading-jobs';
import type { SpeakingGradingJobRepositoryPort } from './speaking-grading-job.port';

describe('EraseSpeakingGradingJobs', () => {
  it('returns the number of jobs erased for the requested subject', async () => {
    const repository = {
      eraseByEndUser: jest.fn(async () => 3),
      countByEndUser: jest.fn(async () => 1),
      countLiveByEndUser: jest.fn(async () => 0),
    } satisfies Pick<
      SpeakingGradingJobRepositoryPort,
      'countByEndUser' | 'countLiveByEndUser' | 'eraseByEndUser'
    >;
    const useCase = new EraseSpeakingGradingJobs(repository);
    const subject = { organizationId: 'org_acme', endUserId: 'learner-1' };

    await expect(useCase.execute(subject, 2)).resolves.toBe(3);
    expect(repository.eraseByEndUser).toHaveBeenCalledWith(subject, 2);
    await expect(useCase.countRemaining(subject)).resolves.toBe(1);
  });
});
