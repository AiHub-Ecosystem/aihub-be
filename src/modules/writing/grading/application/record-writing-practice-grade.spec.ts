import { AppError } from '@/common/errors/app-error';
import type { StoredExerciseGradeDispatchInput } from '@/contracts/writing/v2/practice-grades';
import type { CompletionWriteFor } from '@/modules/idempotency/application/idempotency-repository.port';
import type { WritingPracticeExerciseOwner } from '@/modules/writing/grading/domain/writing-practice-exercise';
import { InMemoryWritingPracticeExerciseRepository } from '@/modules/writing/grading/testing/in-memory-writing-practice-exercise.repository';
import { InMemoryWritingPracticeGradeRepository } from '@/modules/writing/grading/testing/in-memory-writing-practice-grade.repository';
import { RecordWritingPracticeGrade } from './record-writing-practice-grade';
import { WritingPracticeExerciseSnapshots } from './writing-practice-exercise.service';

const owner: WritingPracticeExerciseOwner = {
  environment: 'sandbox',
  organizationId: 'org_acme',
  endUserId: 'learner_42',
};
const EXERCISE_ID = '123e4567-e89b-52d3-a456-426614174000';

const request = {
  owner,
  exerciseId: EXERCISE_ID,
  questionNo: 1,
  userAnswer: 'Forests play a vital role.',
  idempotencyKey: 'grade-key-1',
};

function setup() {
  const exercises = new InMemoryWritingPracticeExerciseRepository();
  exercises.insert({
    ...owner,
    exerciseId: EXERCISE_ID,
    sessionId: '11111111-1111-4111-8111-111111111111',
    exerciseIndex: 1,
    meta: { type: 'short_writing', instruction: 'Rewrite the sentence.' },
    exercise: [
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
    ],
    plannedTypes: ['short_writing'],
  });
  const grades = new InMemoryWritingPracticeGradeRepository();
  const recorder = new RecordWritingPracticeGrade(
    grades,
    new WritingPracticeExerciseSnapshots(exercises),
  );
  return { grades, recorder };
}

const successResult = {
  operation: 'writing.practiceExercises.grades.create',
  downstreamMs: 120,
  data: { outcome: 'succeeded', score: 8, feedback: 'Clear answer.' },
};

function dispatchThrough(
  completionWrite: CompletionWriteFor,
  result: unknown = successResult,
): (input: StoredExerciseGradeDispatchInput) => Promise<unknown> {
  return async () => await completionWrite(result)(undefined, 'reservation-1');
}

describe('RecordWritingPracticeGrade', () => {
  it('derives the dispatch input from the snapshot and stores the completed grade', async () => {
    const { grades, recorder } = setup();
    let seen: StoredExerciseGradeDispatchInput | undefined;

    const result = await recorder.run(request, async (input, write) => {
      seen = input;
      return await dispatchThrough(write)(input);
    });

    expect(seen).toMatchObject({
      exercise_id: EXERCISE_ID,
      question_no: 1,
      user_answer: request.userAnswer,
      grade_request: { exercise_type: 'short_writing', question_no: 1 },
    });
    expect(grades.gradeCount).toBe(1);
    expect(result).toMatchObject({
      downstreamMs: 120,
      data: { question_no: 1, score: 8, outcome: 'succeeded' },
    });
  });

  it('records a failed grade for a provider failure and rethrows it', async () => {
    const { grades, recorder } = setup();
    const failure = new AppError({
      code: 'AI_SERVICE_TIMEOUT',
      message: 'provider timed out',
      retryable: true,
    });

    await expect(
      recorder.run(request, async () => {
        throw failure;
      }),
    ).rejects.toBe(failure);

    expect(grades.gradeCount).toBe(1);
  });

  it('records nothing for a non-provider failure', async () => {
    const { grades, recorder } = setup();
    const failure = new AppError({
      code: 'RATE_LIMITED',
      message: 'too many requests',
      retryable: true,
    });

    await expect(
      recorder.run(request, async () => {
        throw failure;
      }),
    ).rejects.toBe(failure);

    expect(grades.gradeCount).toBe(0);
  });

  it('refuses a malformed completion result before writing a grade', async () => {
    const { grades, recorder } = setup();

    await expect(
      recorder.run(request, async (_input, write) => {
        return await dispatchThrough(write, {
          downstreamMs: 120,
          data: { outcome: 'succeeded' },
        })({} as StoredExerciseGradeDispatchInput);
      }),
    ).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });

    expect(grades.gradeCount).toBe(0);
  });
});
