import { isWritingPracticeExerciseId } from './writing-practice-exercise';

describe('isWritingPracticeExerciseId', () => {
  it.each([
    'not-a-uuid',
    '',
    '123e4567-e89b-12d3-a456-42661417400',
    '123e4567-e89b-12d3-a456-4266141740000',
  ])('rejects %j', (value) => {
    expect(isWritingPracticeExerciseId(value)).toBe(false);
  });

  it('accepts a lowercase uuid', () => {
    expect(
      isWritingPracticeExerciseId('123e4567-e89b-52d3-a456-426614174000'),
    ).toBe(true);
  });
});
