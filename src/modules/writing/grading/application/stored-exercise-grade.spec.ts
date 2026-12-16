import type { WritingPracticeExerciseOwner } from '@/modules/writing/grading/domain/writing-practice-exercise';
import { InMemoryWritingPracticeExerciseRepository } from '@/modules/writing/grading/testing/in-memory-writing-practice-exercise.repository';
import { resolveStoredExerciseGradeInput } from './stored-exercise-grade';
import { WritingPracticeExerciseSnapshots } from './writing-practice-exercise.service';

const owner: WritingPracticeExerciseOwner = {
  environment: 'sandbox',
  organizationId: 'org_acme',
  endUserId: 'learner_42',
};
const EXERCISE_ID = '123e4567-e89b-52d3-a456-426614174000';

function snapshot(type = 'short_writing') {
  return {
    ...owner,
    exerciseId: EXERCISE_ID,
    sessionId: '11111111-1111-4111-8111-111111111111',
    exerciseIndex: 1,
    meta: {
      id: 'provider-1',
      type,
      instruction: 'Rewrite the sentence.',
    },
    exercise:
      type === 'short_writing'
        ? [
            {
              questions_no: 1,
              question_text: 'Forests are important.',
              question_image: null,
              explanation: 'The sample is more precise.',
              hint: ['use a vital role'],
              correct: {
                sample_answer: 'Forests play a vital role.',
                ai_grading_rubric: 'Reward accurate collocation.',
                note: null,
              },
            },
          ]
        : [
            {
              questions_no: 1,
              question_text: 'It is ____.',
              question_image: null,
              explanation: 'One answer.',
              correct: ['increasing'],
            },
          ],
    plannedTypes: ['short_writing'],
  };
}

describe('resolveStoredExerciseGradeInput', () => {
  it('maps only retained content into the existing Writing grade request', async () => {
    const repository = new InMemoryWritingPracticeExerciseRepository();
    repository.insert(snapshot());
    const snapshots = new WritingPracticeExerciseSnapshots(repository);

    await expect(
      resolveStoredExerciseGradeInput(snapshots, owner, EXERCISE_ID, {
        question_no: 1,
        user_answer: ' Forests play a vital role. ',
      }),
    ).resolves.toEqual({
      exercise_type: 'short_writing',
      instruction: 'Rewrite the sentence.',
      question_no: 1,
      question_text: 'Forests are important.',
      question_image: null,
      hint: ['use a vital role'],
      sample_answer: 'Forests play a vital role.',
      ai_grading_rubric: 'Reward accurate collocation.',
      note: null,
      user_answer: ' Forests play a vital role. ',
    });
  });

  it('returns 404 for an exercise outside the owner tuple', async () => {
    const repository = new InMemoryWritingPracticeExerciseRepository();
    repository.insert(snapshot());
    const snapshots = new WritingPracticeExerciseSnapshots(repository);

    await expect(
      resolveStoredExerciseGradeInput(
        snapshots,
        { ...owner, environment: 'production' },
        EXERCISE_ID,
        { question_no: 1, user_answer: 'answer' },
      ),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('rejects a retained exercise that is not short_writing', async () => {
    const repository = new InMemoryWritingPracticeExerciseRepository();
    repository.insert(snapshot('gap_filling'));
    const snapshots = new WritingPracticeExerciseSnapshots(repository);

    await expect(
      resolveStoredExerciseGradeInput(snapshots, owner, EXERCISE_ID, {
        question_no: 1,
        user_answer: 'answer',
      }),
    ).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
  });

  it('rejects a question number that is absent from the snapshot', async () => {
    const repository = new InMemoryWritingPracticeExerciseRepository();
    repository.insert(snapshot());
    const snapshots = new WritingPracticeExerciseSnapshots(repository);

    await expect(
      resolveStoredExerciseGradeInput(snapshots, owner, EXERCISE_ID, {
        question_no: 2,
        user_answer: 'answer',
      }),
    ).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
  });

  it('enforces the stored short-writing answer limit', async () => {
    const repository = new InMemoryWritingPracticeExerciseRepository();
    repository.insert(snapshot());
    const snapshots = new WritingPracticeExerciseSnapshots(repository);

    await expect(
      resolveStoredExerciseGradeInput(snapshots, owner, EXERCISE_ID, {
        question_no: 1,
        user_answer: 'x'.repeat(1_501),
      }),
    ).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    await expect(
      resolveStoredExerciseGradeInput(snapshots, owner, EXERCISE_ID, {
        question_no: 1,
        user_answer: 'x'.repeat(1_500),
      }),
    ).resolves.toMatchObject({ question_no: 1 });
  });

  it('rejects a retained snapshot with no instruction', async () => {
    const repository = new InMemoryWritingPracticeExerciseRepository();
    const stored = snapshot();
    repository.insert({ ...stored, meta: { ...stored.meta, instruction: '' } });
    const snapshots = new WritingPracticeExerciseSnapshots(repository);

    await expect(
      resolveStoredExerciseGradeInput(snapshots, owner, EXERCISE_ID, {
        question_no: 1,
        user_answer: 'answer',
      }),
    ).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
  });
});
