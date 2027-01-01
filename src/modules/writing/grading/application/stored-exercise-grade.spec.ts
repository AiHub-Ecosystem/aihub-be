import { gradeMicroExerciseAdapter } from '@/downstream/writing/writing-micro-exercises.adapters';
import type { WritingPracticeExerciseOwner } from '@/modules/writing/grading/domain/writing-practice-exercise';
import { InMemoryWritingPracticeExerciseRepository } from '@/modules/writing/grading/testing/in-memory-writing-practice-exercise.repository';
import {
  IDENTITY_HEADERS,
  context,
  fixtureRecord,
} from '../../../../../test/support/writing/writing-micro-exercises.adapters.spec-support';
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
        : type === 'long_writing'
          ? [
              {
                questions_no: 1,
                question_text: 'Describe your view.',
                question_image: null,
                explanation: 'Use evidence.',
                hint: ['Explain why.'],
                correct: {
                  sample_answer: 'A considered view.',
                  ai_grading_rubric: 'Reward a clear argument.',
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
  it('round-trips a captured short-writing fixture into the provider request', async () => {
    const captured = fixtureRecord('micro-short_writing.response.json');
    const data = captured['data'] as {
      meta: Record<string, unknown>;
      exercise: Record<string, unknown>[];
    };
    const repository = new InMemoryWritingPracticeExerciseRepository();
    repository.insert({
      ...owner,
      exerciseId: EXERCISE_ID,
      sessionId: '11111111-1111-4111-8111-111111111111',
      exerciseIndex: 1,
      meta: data.meta,
      exercise: data.exercise,
      plannedTypes: ['short_writing'],
    });
    const snapshots = new WritingPracticeExerciseSnapshots(repository);
    const question = data.exercise[0] as Record<string, unknown>;
    const correct = question['correct'] as Record<string, unknown>;
    const userAnswer = 'Everyone has a responsibility, so we should recycle.';

    const input = await resolveStoredExerciseGradeInput(
      snapshots,
      owner,
      EXERCISE_ID,
      { question_no: 1, user_answer: userAnswer },
    );

    expect(gradeMicroExerciseAdapter.buildRequest(input, context)).toEqual({
      method: 'POST',
      path: '/v2/grading-micro-exercise',
      headers: IDENTITY_HEADERS,
      body: {
        instruction: data.meta['instruction'],
        question_no: 1,
        question_text: question['question_text'],
        question_image: question['question_image'],
        hint: question['hint'],
        sample_answer: correct['sample_answer'],
        ai_grading_rubric: correct['ai_grading_rubric'],
        note: correct['note'] ?? null,
        user_answer: userAnswer,
      },
      contentType: 'application/json',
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

  it('resolves grading from an owner-scoped standalone short-writing exercise', async () => {
    const repository = new InMemoryWritingPracticeExerciseRepository();
    const {
      sessionId: _sessionId,
      exerciseIndex: _exerciseIndex,
      ...stored
    } = snapshot();
    repository.insert({ ...stored, plannedTypes: [] });
    const snapshots = new WritingPracticeExerciseSnapshots(repository);

    await expect(
      resolveStoredExerciseGradeInput(snapshots, owner, EXERCISE_ID, {
        question_no: 1,
        user_answer: 'A careful answer.',
      }),
    ).resolves.toMatchObject({ exercise_type: 'short_writing' });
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

  it('resolves long-writing grading from its retained snapshot and allows 4,000 characters', async () => {
    const repository = new InMemoryWritingPracticeExerciseRepository();
    repository.insert(snapshot('long_writing'));
    const snapshots = new WritingPracticeExerciseSnapshots(repository);
    const answer = 'x'.repeat(4_000);

    await expect(
      resolveStoredExerciseGradeInput(snapshots, owner, EXERCISE_ID, {
        question_no: 1,
        user_answer: answer,
      }),
    ).resolves.toEqual({
      exercise_type: 'long_writing',
      instruction: 'Rewrite the sentence.',
      question_no: 1,
      question_text: 'Describe your view.',
      question_image: null,
      hint: ['Explain why.'],
      sample_answer: 'A considered view.',
      ai_grading_rubric: 'Reward a clear argument.',
      note: null,
      user_answer: answer,
    });
    await expect(
      resolveStoredExerciseGradeInput(snapshots, owner, EXERCISE_ID, {
        question_no: 1,
        user_answer: `${answer}x`,
      }),
    ).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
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
