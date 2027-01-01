import type { WritingPracticeExerciseOwner } from '@/modules/writing/grading/domain/writing-practice-exercise';
import { InMemoryWritingPracticeAttemptRepository } from '@/modules/writing/grading/testing/in-memory-writing-practice-attempt.repository';
import { InMemoryWritingPracticeExerciseRepository } from '@/modules/writing/grading/testing/in-memory-writing-practice-exercise.repository';
import { ListWritingPracticeAttempts } from './list-writing-practice-attempts';
import { WritingPracticeExerciseSnapshots } from './writing-practice-exercise.service';

const owner: WritingPracticeExerciseOwner = {
  environment: 'sandbox',
  organizationId: 'org_acme',
  endUserId: 'learner_42',
};
const EXERCISE_ID = '123e4567-e89b-42d3-a456-426614174000';
const OTHER_EXERCISE_ID = '123e4567-e89b-42d3-a456-426614174001';

function setup() {
  const exercises = new InMemoryWritingPracticeExerciseRepository();
  for (const exerciseId of [EXERCISE_ID, OTHER_EXERCISE_ID]) {
    exercises.insert({
      ...owner,
      exerciseId,
      sessionId: '11111111-1111-4111-8111-111111111111',
      exerciseIndex: exerciseId === EXERCISE_ID ? 1 : 2,
      meta: { id: 'provider-1', type: 'gap_filling', instruction: 'Fill.' },
      exercise: [{ questions_no: 1, correct: ['increases'] }],
      plannedTypes: ['gap_filling'],
    });
  }
  const attempts = new InMemoryWritingPracticeAttemptRepository();
  const service = new ListWritingPracticeAttempts(
    new WritingPracticeExerciseSnapshots(exercises),
    attempts,
  );
  return { attempts, service };
}

function attempt(
  attemptId: string,
  receiptTime: string,
  overrides: Record<string, unknown> = {},
) {
  return {
    ...owner,
    attemptId,
    exerciseId: EXERCISE_ID,
    answersFormat: 'by-question-number' as const,
    fromEmbedSession: false,
    answers: { '1': 'increases' },
    reportedScore: { correctCount: 1, total: 1 },
    verifiedScore: { correctCount: 1, total: 1 },
    aggregateTenths: null,
    gradeVerification: null,
    durationMs: 1000,
    completedAt: '2026-12-15T06:00:00.000Z',
    serverReceiptTime: receiptTime,
    status: 'verified' as const,
    ...overrides,
  };
}

describe('ListWritingPracticeAttempts', () => {
  it('lists attempts for an owner-scoped standalone micro exercise', async () => {
    const exercises = new InMemoryWritingPracticeExerciseRepository();
    exercises.insert({
      ...owner,
      exerciseId: EXERCISE_ID,
      meta: { id: 'provider-1', type: 'gap_filling', instruction: 'Fill.' },
      exercise: [{ questions_no: 1, correct: ['increases'] }],
      plannedTypes: [],
    });
    const service = new ListWritingPracticeAttempts(
      new WritingPracticeExerciseSnapshots(exercises),
      new InMemoryWritingPracticeAttemptRepository(),
    );

    await expect(service.execute(owner, EXERCISE_ID, {})).resolves.toEqual({
      attempts: [],
      next_cursor: null,
    });
  });

  it('orders newest-first by server receipt time, ties by attempt ID', async () => {
    const { attempts, service } = setup();
    await attempts.insertAttempt(
      undefined,
      attempt('attempt-a', '2026-12-15T06:00:02.000Z'),
    );
    await attempts.insertAttempt(
      undefined,
      attempt('attempt-c', '2026-12-15T06:00:01.000Z'),
    );
    await attempts.insertAttempt(
      undefined,
      attempt('attempt-b', '2026-12-15T06:00:01.000Z'),
    );
    await attempts.insertAttempt(
      undefined,
      attempt('attempt-d', '2026-12-15T06:00:03.000Z'),
    );

    const result = await service.execute(owner, EXERCISE_ID, {});

    expect(result.attempts.map((row) => row.attempt_id)).toEqual([
      'attempt-d',
      'attempt-a',
      'attempt-c',
      'attempt-b',
    ]);
  });

  it('pages with a bounded limit and a cursor bound to owner and exercise', async () => {
    const { attempts, service } = setup();
    for (const id of ['attempt-a', 'attempt-b', 'attempt-c']) {
      const order = id.slice(-1);
      const seconds = order === 'a' ? 1 : order === 'b' ? 2 : 3;
      await attempts.insertAttempt(
        undefined,
        attempt(id, `2026-12-15T06:00:0${seconds}.000Z`),
      );
    }

    const first = await service.execute(owner, EXERCISE_ID, { limit: '2' });
    expect(first.attempts.map((row) => row.attempt_id)).toEqual([
      'attempt-c',
      'attempt-b',
    ]);
    expect(first.next_cursor).not.toBeNull();

    const cursor = first.next_cursor;
    if (cursor === null) throw new Error('expected a next cursor');
    const second = await service.execute(owner, EXERCISE_ID, {
      limit: '2',
      cursor,
    });
    expect(second.attempts.map((row) => row.attempt_id)).toEqual(['attempt-a']);
    expect(second.next_cursor).toBeNull();

    await expect(
      service.execute({ ...owner, endUserId: 'another-subject' }, EXERCISE_ID, {
        cursor,
      }),
    ).rejects.toMatchObject({ httpStatus: 404 });

    await expect(
      service.execute(owner, OTHER_EXERCISE_ID, { cursor }),
    ).rejects.toMatchObject({ httpStatus: 400 });
  });

  it.each(['0', '201', 'ten'])('refuses the limit %s', async (limit) => {
    const { service } = setup();
    await expect(
      service.execute(owner, EXERCISE_ID, { limit }),
    ).rejects.toMatchObject({ httpStatus: 400 });
  });

  it('preserves scores and grade evidence for an unverified attempt', async () => {
    const { attempts, service } = setup();
    await attempts.insertAttempt(
      undefined,
      attempt('attempt-a', '2026-12-15T06:00:01.000Z', {
        verifiedScore: null,
        status: 'unverified',
        gradeVerification: {
          selectedGradeIds: {},
          reasons: { '1': 'grade_failed' },
        },
      }),
    );

    const result = await service.execute(owner, EXERCISE_ID, {});

    expect(result.attempts[0]).toMatchObject({
      verified_score: null,
      reported_score: { correct_count: 1, total: 1 },
      status: 'unverified',
      grade_verification: { reasons: { '1': 'grade_failed' } },
    });
  });
});
