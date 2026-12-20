import {
  JOB_ID,
  OWNER,
  seededJob,
} from '../../../../../test/support/speaking/speaking-grading-jobs.fixtures';
import { GetSpeakingGradingJob } from './get-speaking-grading-job';

describe('GetSpeakingGradingJob', () => {
  it('reads the owned job through only the lookup capability', async () => {
    const job = seededJob('succeeded');
    const findOwned = jest.fn(async () => job);
    const useCase = new GetSpeakingGradingJob({ findOwned });

    await expect(
      useCase.execute({ owner: OWNER, jobId: JOB_ID }),
    ).resolves.toMatchObject({
      job_id: JOB_ID,
      status: 'succeeded',
    });
    expect(findOwned).toHaveBeenCalledWith(OWNER, JOB_ID);
  });

  it('answers not found without another repository capability', async () => {
    const useCase = new GetSpeakingGradingJob({
      findOwned: async () => undefined,
    });

    await expect(
      useCase.execute({ owner: OWNER, jobId: JOB_ID }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });
});
