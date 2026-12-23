import { EraseSpeakingResultOwnership } from './erase-speaking-result-ownership';
import type { SpeakingV2ResultOwnershipPort } from './speaking-v2-result-ownership.port';

describe('EraseSpeakingResultOwnership', () => {
  it('forwards the subject and batch limit to the ownership repository', async () => {
    const repository = {
      eraseByEndUser: jest.fn(async () => 4),
      countByEndUser: jest.fn(async () => 5),
    } satisfies Pick<
      SpeakingV2ResultOwnershipPort,
      'countByEndUser' | 'eraseByEndUser'
    >;
    const useCase = new EraseSpeakingResultOwnership(repository);
    const subject = { organizationId: 'org_acme', endUserId: 'learner-1' };

    await expect(useCase.execute(subject, 2)).resolves.toBe(4);
    expect(repository.eraseByEndUser).toHaveBeenCalledWith(subject, 2);
    await expect(useCase.countRemaining(subject)).resolves.toBe(5);
  });
});
