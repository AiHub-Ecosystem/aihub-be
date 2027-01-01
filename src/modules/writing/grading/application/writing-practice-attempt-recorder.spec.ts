import { createIdempotencyFingerprint } from '@/modules/idempotency/application/idempotency-fingerprint';
import { IdempotencyService } from '@/modules/idempotency/application/idempotency-service';
import {
  EMBED_SESSION_ATTEMPT_CREATE_OPERATION,
  PRACTICE_ATTEMPT_CREATE_OPERATION,
} from '@/modules/idempotency/public/idempotency-operation';
import { InMemoryIdempotencyRepository } from '@/modules/idempotency/testing/in-memory-idempotency.repository';
import { rejectedRateLimitCount } from '../../../../../test/support/identity/api-key-authenticator.spec-support';

import type { WritingPracticeExerciseOwner } from '@/modules/writing/grading/domain/writing-practice-exercise';
import { InMemoryWritingPracticeAttemptRepository } from '@/modules/writing/grading/testing/in-memory-writing-practice-attempt.repository';
import { InMemoryWritingPracticeExerciseRepository } from '@/modules/writing/grading/testing/in-memory-writing-practice-exercise.repository';
import { InMemoryWritingPracticeGradeRepository } from '@/modules/writing/grading/testing/in-memory-writing-practice-grade.repository';
import { RecordWritingPracticeGrade } from './record-writing-practice-grade';
import { WritingPracticeAttemptRecorder } from './writing-practice-attempt-recorder';
import { WritingPracticeExerciseSnapshots } from './writing-practice-exercise.service';

const owner: WritingPracticeExerciseOwner = {
  environment: 'sandbox',
  organizationId: 'org_acme',
  endUserId: 'learner_42',
};
const SESSION_ID = '11111111-1111-4111-8111-111111111111';
const EXERCISE_ID = '66666666-6666-4666-8666-666666666666';

function setup(
  exerciseType = 'gap_filling',
  exerciseRows?: readonly unknown[],
  idempotency = new InMemoryIdempotencyRepository(),
  standalone = false,
) {
  const exercises = new InMemoryWritingPracticeExerciseRepository();
  exercises.insert({
    ...owner,
    exerciseId: EXERCISE_ID,
    ...(standalone ? {} : { sessionId: SESSION_ID, exerciseIndex: 1 }),
    meta: { id: 'provider-1', type: exerciseType, instruction: 'Fill.' },
    exercise:
      exerciseRows ??
      (exerciseType === 'gap_filling'
        ? [
            { questions_no: 1, correct: ['increases'] },
            { questions_no: 2, correct: ['organise', 'organize'] },
          ]
        : exerciseType === 'long_writing'
          ? [
              {
                questions_no: 1,
                question_text: 'Explain your view.',
                question_image: null,
                explanation: 'Use a clear reason.',
                hint: [],
                correct: {
                  sample_answer: 'A clear view.',
                  ai_grading_rubric: 'Reward a supported argument.',
                },
              },
              {
                questions_no: 2,
                question_text: 'Give an example.',
                question_image: null,
                explanation: 'Be specific.',
                hint: [],
                correct: {
                  sample_answer: 'For example, ...',
                  ai_grading_rubric: 'Reward a relevant example.',
                },
              },
            ]
          : [
              {
                questions_no: 1,
                question_text: 'Write one sentence.',
                question_image: null,
                hint: [],
                correct: {
                  sample_answer: 'x',
                  ai_grading_rubric: 'Reward clarity.',
                  note: null,
                },
              },
            ]),
    plannedTypes:
      standalone || exerciseType === 'long_writing' ? [] : ['gap_filling'],
  });
  const attempts = new InMemoryWritingPracticeAttemptRepository();
  const grades = new InMemoryWritingPracticeGradeRepository();
  const service = new WritingPracticeAttemptRecorder(
    new IdempotencyService(idempotency),
    new WritingPracticeExerciseSnapshots(exercises),
    attempts,
    grades,
  );
  return { attempts, exercises, grades, idempotency, service };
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
      answers: { '1': 'increases', '2': 'organize' },
      reported_score: { correct_count: 1, total: 2 },
      duration_ms: 42_000,
      completed_at: '2026-12-15T06:00:00.000Z',
      ...overrides,
    },
  };
}

describe('WritingPracticeAttemptRecorder', () => {
  it('records an objective attempt for a retained standalone micro exercise', async () => {
    const { attempts, service } = setup(
      'gap_filling',
      undefined,
      undefined,
      true,
    );

    const result = await service.execute(submission());

    expect(result).toMatchObject({
      exercise_id: EXERCISE_ID,
      status: 'verified',
      verified_score: { correct_count: 2, total: 2 },
    });
    expect(attempts.attemptCount).toBe(1);
  });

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

  it('keeps the gap_filling replay to the 2.26.0 key set', async () => {
    const { service } = setup();
    const input = submission();

    const first = await service.execute(input);
    const replay = await service.execute({ ...input, requestId: 'req-2' });

    // Neither response carries the subject stamp: it belongs only to the
    // persisted body (ADR-0254 d18).
    expect(first).not.toHaveProperty('end_user_id');
    expect(Object.keys(replay).sort()).toEqual([
      'aggregate_tenths',
      'answers',
      'attempt_id',
      'completed_at',
      'duration_ms',
      'exercise_id',
      'grade_verification',
      'reported_score',
      'server_receipt_time',
      'status',
      'verified_score',
    ]);
  });

  it('reports a missing grade for an answered short-writing question', async () => {
    const { service } = setup('short_writing');

    const first = await service.execute(
      submission({ answers: { '1': 'A complete sentence.' } }),
    );

    expect(first).toMatchObject({
      status: 'unverified',
      verified_score: null,
      aggregate_tenths: null,
      grade_verification: {
        selected_grade_ids: {},
        reasons: { '1': 'missing_grade' },
      },
    });
    const replay = await service.execute(
      submission({
        answers: { '1': 'A complete sentence.' },
      }),
    );
    expect(replay).toEqual(first);
  });

  it('selects a stored grade through the in-memory wiring', async () => {
    const { exercises, grades, service } = setup('short_writing');
    const recorder = new RecordWritingPracticeGrade(
      grades,
      new WritingPracticeExerciseSnapshots(exercises),
    );
    await recorder.run(
      {
        owner,
        exerciseId: EXERCISE_ID,
        questionNo: 1,
        userAnswer: 'A complete sentence.',
        idempotencyKey: 'grade-key-1',
      },
      async (_prepared, completionWrite) =>
        completionWrite({
          operation: 'writing.practiceExercises.grades.create',
          downstreamMs: 120,
          data: { outcome: 'succeeded', score: 8, feedback: 'Clear answer.' },
        })(undefined, 'reservation-1'),
    );

    const result = await service.execute(
      submission({ answers: { '1': 'A complete sentence.' } }),
    );

    expect(result).toMatchObject({
      status: 'verified',
      aggregate_tenths: 80,
    });
    expect(result.grade_verification?.selected_grade_ids['1']).toMatch(
      /^[0-9a-f]{64}$/,
    );
  });

  it('verifies a long-writing attempt only after every exact answer has a successful grade', async () => {
    const { exercises, grades, service } = setup('long_writing');
    const recorder = new RecordWritingPracticeGrade(
      grades,
      new WritingPracticeExerciseSnapshots(exercises),
    );
    const answers = { '1': 'x'.repeat(4_000), '2': 'A relevant example.' };
    await expect(
      service.execute(submission({ answers: { '1': 'x'.repeat(4_001) } })),
    ).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    const recordGrade = async (
      questionNo: number,
      userAnswer: string,
      score: number,
    ) =>
      recorder.run(
        {
          owner,
          exerciseId: EXERCISE_ID,
          questionNo,
          userAnswer,
          idempotencyKey: `long-grade-${questionNo}`,
        },
        async (_prepared, completionWrite) =>
          completionWrite({
            operation: 'writing.practiceExercises.grades.create',
            downstreamMs: 120,
            data: {
              outcome: 'succeeded',
              score,
              feedback: 'Clear answer.',
            },
          })(undefined, `long-grade-reservation-${questionNo}`),
      );

    await recordGrade(1, answers['1'], 8);
    const partial = await service.execute(
      submission({
        answers,
      }),
    );
    expect(partial).toMatchObject({
      status: 'unverified',
      grade_verification: { reasons: { '2': 'missing_grade' } },
    });

    await recordGrade(2, answers['2'], 7);
    const complete = await service.execute({
      ...submission({
        answers,
      }),
      idempotencyKey: 'attempt-key-2',
      requestId: 'req-attempt-2',
    });
    expect(complete).toMatchObject({
      status: 'verified',
      aggregate_tenths: 75,
      verified_score: { aggregate: 7.5 },
      grade_verification: { reasons: {} },
    });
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
          answers: { '1': 'decrease' },
        }),
      ),
    ).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    expect(attempts.attemptCount).toBe(1);
  });

  it('refuses a malformed stored replay instead of returning it', async () => {
    const idempotency = new InMemoryIdempotencyRepository();
    // A completed record whose body is not a practice attempt, as an older
    // or broken writer could have stored: the replay must be refused.
    const reservation = {
      organizationId: owner.organizationId,
      operation: PRACTICE_ATTEMPT_CREATE_OPERATION,
      actorScope: 'sandbox',
      idempotencyKey: 'attempt-key-1',
      fingerprintHex: createIdempotencyFingerprint({
        organizationId: owner.organizationId,
        operation: PRACTICE_ATTEMPT_CREATE_OPERATION,
        environment: 'sandbox',
        actorId: owner.endUserId,
        requestBody: { exercise_id: EXERCISE_ID, ...submission().body },
      }),
      requestId: 'req-stored',
      expiresAt: new Date(Date.now() + 60_000),
    };
    await idempotency.reserve(reservation);
    await idempotency.complete({
      ...reservation,
      responseStatus: 200,
      responseBody: { attempt_id: 42 },
    });
    const { service } = setup('gap_filling', undefined, idempotency);

    await expect(service.execute(submission())).rejects.toMatchObject({
      code: 'INTERNAL_ERROR',
    });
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
      service.execute(submission({ answers: { '9': 'x' } })),
    ).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    expect(attempts.attemptCount).toBe(0);
  });

  it('keeps objective text answers within the 2,000-character limit', async () => {
    const { attempts, service } = setup();

    await expect(
      service.execute(submission({ answers: { '1': 'x'.repeat(2_001) } })),
    ).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    expect(attempts.attemptCount).toBe(0);
  });

  it('rejects attempts against a short-writing exercise, which uses the grade route', async () => {
    const { attempts, service } = setup('short_writing');

    const result = await service.execute(
      submission({ answers: { '1': 'A complete sentence.' } }),
    );

    expect(result).toMatchObject({
      status: 'unverified',
      verified_score: null,
      aggregate_tenths: null,
      grade_verification: {
        selected_grade_ids: {},
        reasons: {},
      },
    });
    expect(attempts.attemptCount).toBe(1);
  });

  it.each([
    [
      'multiple_choice_single',
      [
        {
          questions_no: 1,
          options: { A: 'is', B: 'are', C: 'were', D: 'be' },
          correct: 'A',
        },
      ],
      { '1': 'A' },
      1,
    ],
    [
      'multiple_choice_multiple',
      [
        {
          questions_no: 1,
          options: { A: 'is', B: 'are', C: 'has', D: 'have' },
          correct: ['B', 'D'],
        },
      ],
      { '1': ['D', 'B'] },
      1,
    ],
    [
      'choose_from_list',
      [{ questions_no: 1, options: ['one', 'two'], correct: 'two' }],
      { '1': 'one' },
      0,
    ],
    [
      'annotation',
      [
        {
          questions_no: 1,
          text_for_annotation: 'Sales 📈 was rising.',
          correct: ['was rising'],
        },
      ],
      { '1': [{ start: 9, end: 19 }] },
      1,
    ],
    [
      'reorder',
      [
        {
          questions_no: 1,
          options: ['first', 'second', 'third'],
          correct: 'B-A-C',
        },
      ],
      { '1': ['B', 'A', 'C'] },
      1,
    ],
  ] as const)(
    'verifies a %s attempt from the retained key',
    async (type, rows, answers, correctCount) => {
      const { attempts, service } = setup(type, rows);

      const result = await service.execute(submission({ answers }));

      expect(result.verified_score).toEqual({
        correct_count: correctCount,
        total: rows.length,
      });
      expect(attempts.attemptCount).toBe(1);
    },
  );

  it.each([
    [
      'multiple_choice_single',
      [
        {
          questions_no: 1,
          options: { A: 'is', B: 'are', C: 'were', D: 'be' },
          correct: 'A',
        },
      ],
      { '1': 'E' },
    ],
    [
      'multiple_choice_multiple',
      [
        {
          questions_no: 1,
          options: { A: 'is', B: 'are' },
          correct: ['B'],
        },
      ],
      { '1': ['B', 'B'] },
    ],
    [
      'choose_from_list',
      [{ questions_no: 1, options: ['one', 'two'], correct: 'two' }],
      { '1': 'three' },
    ],
    [
      'annotation',
      [
        {
          questions_no: 1,
          text_for_annotation: 'Sales was rising.',
          correct: ['was rising'],
        },
      ],
      { '1': [{ start: 5, end: 5 }] },
    ],
    [
      'reorder',
      [
        {
          questions_no: 1,
          options: ['first', 'second'],
          correct: 'B-A',
        },
      ],
      { '1': ['B'] },
    ],
  ] as const)(
    'rejects a malformed %s submission before storing',
    async (type, rows, answers) => {
      const { attempts, service } = setup(type, rows);

      await expect(
        service.execute(submission({ answers })),
      ).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
      expect(attempts.attemptCount).toBe(0);
    },
  );

  it('refuses an unusable retained answer key as a server-side data failure', async () => {
    const { attempts, service } = setup('choose_from_list', [
      { questions_no: 1, options: ['one', 'two'], correct: 'three' },
    ]);

    await expect(service.execute(submission())).rejects.toMatchObject({
      code: 'INTERNAL_ERROR',
      retryable: false,
    });
    expect(attempts.attemptCount).toBe(0);
  });

  it('requires an idempotency key', async () => {
    const { service } = setup();

    await expect(
      service.execute({ ...submission(), idempotencyKey: undefined }),
    ).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
  });

  it('isolates embed session keys from API-key and other-exercise keys up to 255 UTF-8 bytes', async () => {
    const secondExerciseId = '77777777-7777-4777-8777-777777777777';
    const idempotency = new InMemoryIdempotencyRepository();
    const { attempts, exercises, service } = setup(
      'gap_filling',
      undefined,
      idempotency,
    );
    exercises.insert({
      ...owner,
      exerciseId: secondExerciseId,
      sessionId: '22222222-2222-4222-8222-222222222222',
      exerciseIndex: 1,
      meta: { id: 'provider-2', type: 'gap_filling', instruction: 'Fill.' },
      exercise: [
        { questions_no: 1, correct: ['increases'] },
        { questions_no: 2, correct: ['organise', 'organize'] },
      ],
      plannedTypes: ['gap_filling'],
    });
    const maxKey = 'k'.repeat(255);
    const apiAttempt = await service.execute({
      ...submission(),
      idempotencyKey: maxKey,
    });
    const sessionAttempt = await service.execute({
      ...submission(),
      idempotencyKey: maxKey,
      embedSession: true,
    });
    const secondExerciseAttempt = await service.execute({
      ...submission(),
      exerciseId: secondExerciseId,
      idempotencyKey: maxKey,
      embedSession: true,
    });
    const replay = await service.execute({
      ...submission(),
      idempotencyKey: maxKey,
      embedSession: true,
    });

    expect(attempts.attemptById(apiAttempt.attempt_id)?.fromEmbedSession).toBe(
      false,
    );
    expect(
      attempts.attemptById(sessionAttempt.attempt_id)?.fromEmbedSession,
    ).toBe(true);
    expect(sessionAttempt.attempt_id).not.toBe(apiAttempt.attempt_id);
    expect(secondExerciseAttempt.attempt_id).not.toBe(
      sessionAttempt.attempt_id,
    );
    expect(replay.attempt_id).toBe(sessionAttempt.attempt_id);
    expect(attempts.attemptCount).toBe(3);

    await expect(
      service.execute({
        ...submission(),
        idempotencyKey: 'k'.repeat(256),
        embedSession: true,
      }),
    ).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    await expect(
      new IdempotencyService(idempotency).findCompletedReplay({
        organizationId: owner.organizationId,
        operation: EMBED_SESSION_ATTEMPT_CREATE_OPERATION,
        environment: 'sandbox',
        actorId: owner.endUserId,
        idempotencyKey: maxKey,
        requestBody: { exercise_id: EXERCISE_ID, ...submission().body },
      }),
    ).resolves.toBeUndefined();
  });

  it('enforces 20 session attempts per 24 hours, records rate_limit once, and releases refused keys', async () => {
    const { attempts, service } = setup();
    const baseTime = new Date('2026-12-15T06:00:00.000Z');
    for (let index = 0; index < 20; index += 1) {
      attempts.setNow(new Date(baseTime.getTime() + index * 1_000));
      await service.execute({
        ...submission(),
        idempotencyKey: `session-key-${index}`,
        embedSession: true,
      });
    }

    // Replays and API-key attempts do not count or get blocked.
    attempts.setNow(new Date(baseTime.getTime() + 60_000));
    const replayed = await service.execute({
      ...submission(),
      idempotencyKey: 'session-key-0',
      embedSession: true,
    });
    expect(replayed.server_receipt_time).toBe(baseTime.toISOString());
    const apiAttempt = await service.execute({
      ...submission(),
      idempotencyKey: 'api-after-limit',
    });
    expect(attempts.attemptById(apiAttempt.attempt_id)?.fromEmbedSession).toBe(
      false,
    );

    const before = await rejectedRateLimitCount();
    await expect(
      service.execute({
        ...submission(),
        idempotencyKey: 'session-key-20',
        embedSession: true,
      }),
    ).rejects.toMatchObject({
      code: 'RATE_LIMITED',
      httpStatus: 429,
      retryAfterMs: 24 * 60 * 60 * 1_000 - 60_000,
    });
    expect(await rejectedRateLimitCount()).toBe(before + 1);
    expect(attempts.attemptCount).toBe(21);

    // Invalid answers do not count and release their key.
    await expect(
      service.execute({
        ...submission({ answers: { '99': 'bad' } }),
        idempotencyKey: 'invalid-session-key',
        embedSession: true,
      }),
    ).rejects.toMatchObject({ code: 'INVALID_REQUEST' });

    // Once the oldest session attempt turns 24 hours old, the refused key works.
    attempts.setNow(new Date(baseTime.getTime() + 24 * 60 * 60 * 1_000));
    const reopened = await service.execute({
      ...submission(),
      idempotencyKey: 'session-key-20',
      embedSession: true,
    });
    expect(reopened.status).toBe('verified');
    expect(attempts.attemptCount).toBe(22);
  });

  it('accepts writing exercises and rejects vanished exercises for embed sessions', async () => {
    const writing = setup('short_writing');
    const recorded = await writing.service.execute({
      ...submission({ answers: { '1': 'text' } }),
      idempotencyKey: 'short-writing-session',
      embedSession: true,
    });
    expect(recorded).toMatchObject({
      status: 'unverified',
      verified_score: null,
      aggregate_tenths: null,
    });
    expect(
      writing.attempts.attemptById(recorded.attempt_id)?.fromEmbedSession,
    ).toBe(true);

    const vanished = setup();
    vanished.attempts.markSessionExerciseMissing(EXERCISE_ID);
    await expect(
      vanished.service.execute({
        ...submission(),
        idempotencyKey: 'vanished-session',
        embedSession: true,
      }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(vanished.attempts.attemptCount).toBe(0);
  });
});
