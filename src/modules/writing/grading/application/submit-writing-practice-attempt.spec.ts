import { IdempotencyService } from '@/modules/idempotency/application/idempotency-service';
import { InMemoryIdempotencyRepository } from '@/modules/idempotency/testing/in-memory-idempotency.repository';

import type { WritingPracticeExerciseOwner } from '@/modules/writing/grading/domain/writing-practice-exercise';
import { InMemoryWritingPracticeAttemptRepository } from '@/modules/writing/grading/testing/in-memory-writing-practice-attempt.repository';
import { InMemoryWritingPracticeExerciseRepository } from '@/modules/writing/grading/testing/in-memory-writing-practice-exercise.repository';
import { SubmitWritingPracticeAttempt } from './submit-writing-practice-attempt';
import { deriveWritingPracticeExerciseId } from './writing-practice-exercise-identity';
import { WritingPracticeExerciseSnapshots } from './writing-practice-exercise.service';

const owner: WritingPracticeExerciseOwner = {
  environment: 'sandbox',
  organizationId: 'org_acme',
  endUserId: 'learner_42',
};
const SESSION_ID = '11111111-1111-4111-8111-111111111111';
const EXERCISE_ID = deriveWritingPracticeExerciseId(owner, SESSION_ID, 1);
const NOW = new Date('2026-12-15T06:00:01.000Z');

function setup(exerciseType = 'gap_filling') {
  const exercises = new InMemoryWritingPracticeExerciseRepository();
  exercises.insert({
    ...owner,
    exerciseId: EXERCISE_ID,
    sessionId: SESSION_ID,
    exerciseIndex: 1,
    meta: { id: 'provider-1', type: exerciseType, instruction: 'Fill.' },
    exercise:
      exerciseType === 'gap_filling'
        ? [
            { questions_no: 1, correct: ['increases'] },
            { questions_no: 2, correct: ['organise', 'organize'] },
          ]
        : [{ questions_no: 1, correct: { sample_answer: 'x' } }],
    plannedTypes: ['gap_filling'],
  });
  const attempts = new InMemoryWritingPracticeAttemptRepository();
  const service = new SubmitWritingPracticeAttempt(
    new IdempotencyService(new InMemoryIdempotencyRepository()),
    new WritingPracticeExerciseSnapshots(exercises),
    attempts,
    () => NOW,
  );
  return { attempts, service };
}

function submission(overrides: Record<string, unknown> = {}) {
  return {
    owner,
    exerciseId: EXERCISE_ID,
    idempotencyKey: 'attempt-key-1',
    requestId: 'req-attempt-1',
    signal: new AbortController().signal,
    deadlineAt: new Date(Date.now() + 10_000),
    timeoutMs: 10_000,
    body: {
      answers_format: 'by-question-number' as const,
      answers: [
        { question_no: 1, answer: 'increases' },
        { question_no: 2, answer: 'organize' },
      ],
      reported_score: { correct_count: 1, total: 2 },
      duration_ms: 42_000,
      completed_at: '2026-12-15T06:00:00.000Z',
      ...overrides,
    },
  };
}

describe('SubmitWritingPracticeAttempt', () => {
  it('stores the verified attempt with reported evidence kept separate', async () => {
    const { attempts, service } = setup();

    const result = await service.execute(submission());

    expect(result).toMatchObject({
      exercise_id: EXERCISE_ID,
      status: 'verified',
      reported_score: { correct_count: 1, total: 2 },
      verified_score: { correct_count: 2, total: 2 },
      duration_ms: 42_000,
      completed_at: '2026-12-15T06:00:00.000Z',
      server_receipt_time: '2026-12-15T06:00:01.000Z',
    });
    expect(result.attempt_id).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    );
    expect(attempts.attemptById(result.attempt_id)).toMatchObject({
      exerciseId: EXERCISE_ID,
      organizationId: 'org_acme',
      verifiedScore: { correctCount: 2, total: 2 },
    });
    expect(attempts.attemptCount).toBe(1);
  });

  it('replays the same attempt for the same key and body', async () => {
    const { attempts, service } = setup();
    const input = submission();

    const first = await service.execute(input);
    const replay = await service.execute({ ...input, requestId: 'req-2' });

    expect(replay).toEqual(first);
    expect(attempts.attemptCount).toBe(1);
  });

  it('conflicts when the key is reused with a changed body', async () => {
    const { attempts, service } = setup();
    await service.execute(submission());

    await expect(
      service.execute(
        submission({
          answers: [{ question_no: 1, answer: 'decrease' }],
        }),
      ),
    ).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    expect(attempts.attemptCount).toBe(1);
  });

  it('answers 404 for a foreign owner and stores nothing', async () => {
    const { attempts, service } = setup();

    await expect(
      service.execute(
        submission().owner.organizationId === 'org_acme'
          ? {
              ...submission(),
              owner: { ...owner, organizationId: 'org_other' },
            }
          : submission(),
      ),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(attempts.attemptCount).toBe(0);
  });

  it('rejects an unknown question_no before storing', async () => {
    const { attempts, service } = setup();

    await expect(
      service.execute(
        submission({ answers: [{ question_no: 9, answer: 'x' }] }),
      ),
    ).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    expect(attempts.attemptCount).toBe(0);
  });

  it('rejects attempts against a non-gap-filling exercise in this slice', async () => {
    const { attempts, service } = setup('short_writing');

    await expect(service.execute(submission())).rejects.toMatchObject({
      code: 'INVALID_REQUEST',
    });
    expect(attempts.attemptCount).toBe(0);
  });

  it('requires an idempotency key', async () => {
    const { service } = setup();

    await expect(
      service.execute({ ...submission(), idempotencyKey: undefined }),
    ).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
  });
});
