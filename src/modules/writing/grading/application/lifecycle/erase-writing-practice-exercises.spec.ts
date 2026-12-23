import type { WritingPracticeExerciseRepositoryPort } from '@/modules/writing/grading/application/writing-practice-exercise.port';
import { EraseWritingPracticeExercises } from './erase-writing-practice-exercises';

describe('EraseWritingPracticeExercises', () => {
  it('forwards the subject and batch limit and returns the erased count', async () => {
    const repository = {
      eraseByEndUser: jest.fn(async () => 2),
      countByEndUser: jest.fn(async () => 3),
    } satisfies Pick<
      WritingPracticeExerciseRepositoryPort,
      'countByEndUser' | 'eraseByEndUser'
    >;
    const useCase = new EraseWritingPracticeExercises(repository);
    const subject = { organizationId: 'org_acme', endUserId: 'learner-1' };

    await expect(useCase.execute(subject, 2)).resolves.toEqual({ erased: 2 });
    expect(repository.eraseByEndUser).toHaveBeenCalledWith(subject, 2);
    await expect(useCase.countRemaining(subject)).resolves.toBe(3);
  });
});
