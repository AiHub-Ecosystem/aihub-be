import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import type { Pool } from 'pg';

import type { OperationId } from '@/catalog/operations/operation-id';
import { AppError } from '@/common/errors/app-error';
import { IdempotencyService } from '@/modules/idempotency/application/idempotency-service';
import { PostgresIdempotencyRepository } from '@/modules/idempotency/infrastructure/postgres-idempotency.repository';
import { ListWritingPracticeAttempts } from '@/modules/writing/grading/application/list-writing-practice-attempts';
import { RecordWritingPracticeGrade } from '@/modules/writing/grading/application/record-writing-practice-grade';
import { WritingPracticeAttemptRecorder } from '@/modules/writing/grading/application/writing-practice-attempt-recorder';
import type { WritingPracticeAttemptRepositoryPort } from '@/modules/writing/grading/application/writing-practice-attempt.port';
import { WritingPracticeExerciseSnapshots } from '@/modules/writing/grading/application/writing-practice-exercise.service';
import type { WritingPracticeGradeRepositoryPort } from '@/modules/writing/grading/application/writing-practice-grade.port';
import { PostgresWritingPracticeAttemptRepository } from '@/modules/writing/grading/infrastructure/postgres-writing-practice-attempt.repository';
import { PostgresWritingPracticeExerciseRepository } from '@/modules/writing/grading/infrastructure/postgres-writing-practice-exercise.repository';
import { PostgresWritingPracticeGradeRepository } from '@/modules/writing/grading/infrastructure/postgres-writing-practice-grade.repository';
import { EraseWritingPracticeExercises } from '@/modules/writing/public/grading';
import { createTestPool, testDatabaseUrl } from '../shared/database';
import { createFixturePrismaClient } from '../shared/fixture-prisma-client';

// Practice-exercise snapshots (#2411) commit with their idempotency
// completion in one transaction (ADR-0254 decision 18): the snapshot write
// is the real Writing completion write, run by the Postgres idempotency
// repository inside its completion transaction.

const ORGANIZATION_ID = 'org_practice_exercises';
const OTHER_ORGANIZATION_ID = 'org_practice_exercises_other';
const END_USER_ID = 'learner-42';
const OTHER_END_USER_ID = 'learner-43';
const SESSION_ID = '11111111-1111-4111-8111-111111111111';
const OTHER_SESSION_ID = '22222222-2222-4222-8222-222222222222';
const OPERATION =
  'writing.v2.practice-sessions.micro-exercises.create' as const;
const LONG_WRITING_OPERATION =
  'writing.v2.long-writing-exercises.create' as const;
type GradeDispatchResult = {
  operation: string;
  downstreamMs: number;
  data: { outcome: 'succeeded'; score: number; feedback: string };
};
const ACTOR_SCOPE = 'sandbox:learner-42';
const FINGERPRINT = 'ab'.repeat(32);

const owner = {
  environment: 'sandbox' as const,
  organizationId: ORGANIZATION_ID,
  endUserId: END_USER_ID,
};

let pool: Pool;
let client: ReturnType<typeof createFixturePrismaClient>;
let exercises: PostgresWritingPracticeExerciseRepository;
let idempotency: PostgresIdempotencyRepository;
let submitAttempt: WritingPracticeAttemptRecorder;

beforeAll(() => {
  client = createFixturePrismaClient(testDatabaseUrl());
  pool = createTestPool();
  exercises = new PostgresWritingPracticeExerciseRepository(client);
  idempotency = new PostgresIdempotencyRepository(client);
  submitAttempt = new WritingPracticeAttemptRecorder(
    new IdempotencyService(idempotency),
    new WritingPracticeExerciseSnapshots(exercises),
    new PostgresWritingPracticeAttemptRepository(client),
    new PostgresWritingPracticeGradeRepository(client),
  );
});

afterAll(async () => {
  await client.close();
  await pool.end();
});

beforeEach(async () => {
  await pool.query(
    'DELETE FROM writing_practice_exercises WHERE organization_id = ANY($1)',
    [[ORGANIZATION_ID, OTHER_ORGANIZATION_ID]],
  );
  await pool.query(
    'DELETE FROM idempotency_records WHERE organization_id = ANY($1)',
    [[ORGANIZATION_ID, OTHER_ORGANIZATION_ID]],
  );
});

function providerResult(questionText = 'It is ____.') {
  const shortWriting = questionText === 'short_writing';
  return {
    data: {
      meta: {
        id: 'provider-1',
        type: shortWriting ? 'short_writing' : 'gap_filling',
        instruction: shortWriting ? 'Rewrite the sentence.' : 'Fill the gaps.',
      },
      exercise: [
        shortWriting
          ? {
              questions_no: 1,
              question_text: 'Forests are important.',
              question_image: null,
              explanation: 'Use the target collocation.',
              hint: ['play a vital role'],
              correct: {
                sample_answer: 'Forests play a vital role.',
                ai_grading_rubric: 'Reward accurate collocation.',
                note: null,
              },
            }
          : {
              questions_no: 1,
              question_text: questionText,
              correct: ['increasing'],
            },
      ],
      planned_types: ['gap_filling', 'short_writing', 'reorder'],
    },
  };
}

const OBJECTIVE_VECTORS = JSON.parse(
  readFileSync(
    join(
      process.cwd(),
      'src/contracts/writing/v2/practice-grading-vectors.v1.json',
    ),
    'utf8',
  ),
) as {
  objective: {
    type: string;
    data: {
      meta: Record<string, unknown>;
      exercise: Record<string, unknown>[];
    };
    attempts: {
      name: string;
      answers: Record<
        string,
        string | string[] | { start: number; end: number }[]
      >;
      expect: { error?: string; correct_count?: number; total?: number };
    }[];
  }[];
};

function vectorResult(vector: (typeof OBJECTIVE_VECTORS.objective)[number]) {
  return {
    data: {
      ...vector.data,
      planned_types: [vector.type, 'gap_filling', 'short_writing'],
    },
  };
}

interface PreparedCompletion {
  readonly exerciseId: string;
  readonly write: (transaction: unknown) => Promise<unknown>;
}

async function completionFor(
  sessionId: string,
  exerciseIndex: number,
  result: ReturnType<typeof providerResult>,
  runHook = true,
): Promise<PreparedCompletion> {
  const snapshots = new WritingPracticeExerciseSnapshots(exercises);
  const hooks = snapshots.hooksFor(owner, {
    session_id: sessionId,
    exercise_index: exerciseIndex,
  });
  if (runHook) await hooks.beforeResultStored(result);
  return {
    // The id is drawn by the hook, so read it back from the result it stamped.
    exerciseId: String(
      (result.data.meta as Record<string, unknown>)['exercise_id'],
    ),
    write: hooks.completionWrite(result),
  };
}

async function completeWith(
  key: string,
  requestId: string,
  prepared: PreparedCompletion,
  operation: OperationId = OPERATION,
  endUserId?: string,
): Promise<void> {
  const reservation = await idempotency.reserve({
    organizationId: ORGANIZATION_ID,
    operation,
    actorScope: ACTOR_SCOPE,
    ...(endUserId === undefined ? {} : { endUserId }),
    idempotencyKey: key,
    fingerprintHex: FINGERPRINT,
    requestId,
    expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
  });
  if (reservation.kind !== 'claimed')
    throw new Error('fixture key was not claimed');
  await idempotency.complete({
    organizationId: ORGANIZATION_ID,
    operation,
    actorScope: ACTOR_SCOPE,
    idempotencyKey: key,
    requestId,
    responseStatus: 200,
    responseBody: { exerciseId: prepared.exerciseId },
    inCompletionTransaction: prepared.write,
  });
}

describe('writing practice exercises (real Postgres)', () => {
  it('commits the snapshot with the idempotency completion', async () => {
    const prepared = await completionFor(SESSION_ID, 1, providerResult());

    await completeWith('complete-with-snapshot', 'req-snapshot-1', prepared);

    await expect(
      exercises.findByIdForOwner(owner, prepared.exerciseId),
    ).resolves.toMatchObject({
      sessionId: SESSION_ID,
      exerciseIndex: 1,
      plannedTypes: ['gap_filling', 'short_writing', 'reorder'],
    });
    await expect(
      exercises.findByOwnerAndSessionIndex(owner, SESSION_ID, 1),
    ).resolves.toMatchObject({ exerciseId: prepared.exerciseId });
    const replay = await idempotency.reserve({
      organizationId: ORGANIZATION_ID,
      operation: OPERATION,
      actorScope: ACTOR_SCOPE,
      idempotencyKey: 'complete-with-snapshot',
      fingerprintHex: FINGERPRINT,
      requestId: 'req-snapshot-replay',
      expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
    });
    expect(replay.kind).toBe('replay');
  });

  it('retains, grades, attempts, lists and erases standalone Long Writing without session identity', async () => {
    const result = {
      data: {
        meta: {
          id: 'provider-long-1',
          type: 'long_writing',
          ai_grading: 'Write clearly.',
          error_code: ['LR04'],
          difficulty: 'B2',
          topic: 'recycling',
          instruction: 'Write an essay.',
          number_of_questions: 2,
        },
        exercise: [
          {
            questions_no: 1,
            question_text: 'Discuss the issue.',
            question_image: null,
            explanation: 'Develop your view.',
            hint: ['Give a reason.'],
            correct: {
              sample_answer: 'A considered answer.',
              ai_grading_rubric: 'Reward a supported argument.',
            },
          },
          {
            questions_no: 2,
            question_text: 'Give one example.',
            question_image: null,
            explanation: 'Be specific.',
            hint: ['Support your view.'],
            correct: {
              sample_answer: 'For example, ...',
              ai_grading_rubric: 'Reward a relevant example.',
            },
          },
        ],
      },
    };
    const hooks = new WritingPracticeExerciseSnapshots(
      exercises,
    ).hooksForStandalone(owner);
    await hooks.beforeResultStored(result);
    const exerciseId = String(
      (result.data.meta as Record<string, unknown>)['exercise_id'],
    );
    await completeWith(
      'standalone-long-write',
      'req-standalone-long-write',
      { exerciseId, write: hooks.completionWrite(result) },
      LONG_WRITING_OPERATION,
      END_USER_ID,
    );

    const replay = await idempotency.reserve({
      organizationId: ORGANIZATION_ID,
      operation: LONG_WRITING_OPERATION,
      actorScope: ACTOR_SCOPE,
      endUserId: END_USER_ID,
      idempotencyKey: 'standalone-long-write',
      fingerprintHex: FINGERPRINT,
      requestId: 'req-standalone-long-write-replay',
      expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
    });
    expect(replay).toMatchObject({
      kind: 'replay',
      responseStatus: 200,
      responseBody: result,
    });
    const changedBody = await idempotency.reserve({
      organizationId: ORGANIZATION_ID,
      operation: LONG_WRITING_OPERATION,
      actorScope: ACTOR_SCOPE,
      endUserId: END_USER_ID,
      idempotencyKey: 'standalone-long-write',
      fingerprintHex: 'cd'.repeat(32),
      requestId: 'req-standalone-long-write-conflict',
      expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
    });
    expect(changedBody).toEqual({ kind: 'conflict', reason: 'fingerprint' });

    await expect(
      exercises.findByIdForOwner(owner, exerciseId),
    ).resolves.toMatchObject({
      exerciseId,
      meta: { exercise_id: exerciseId, type: 'long_writing' },
      plannedTypes: [],
      exercise: [
        { questions_no: 1, correct: { sample_answer: 'A considered answer.' } },
        { questions_no: 2, correct: { sample_answer: 'For example, ...' } },
      ],
    });
    await expect(
      exercises.findByIdForOwner(
        { ...owner, endUserId: OTHER_END_USER_ID },
        exerciseId,
      ),
    ).resolves.toBeUndefined();

    const gradeRecorder = new RecordWritingPracticeGrade(
      new PostgresWritingPracticeGradeRepository(client),
      new WritingPracticeExerciseSnapshots(exercises),
    );
    const gradeQuestion = async (
      questionNo: number,
      userAnswer: string,
      score: number,
    ) =>
      gradeRecorder.run(
        {
          owner,
          exerciseId,
          questionNo,
          userAnswer,
          idempotencyKey: `standalone-grade-${questionNo}`,
        },
        async (dispatchInput, completionWrite) =>
          (
            await new IdempotencyService(
              idempotency,
            ).execute<GradeDispatchResult>(
              {
                organizationId: ORGANIZATION_ID,
                operation: 'writing.practiceExercises.grades.create',
                environment: 'sandbox' as const,
                idempotencyKey: `standalone-grade-${questionNo}`,
                actorId: END_USER_ID,
                requestBody: {
                  exercise_id: dispatchInput.exercise_id,
                  question_no: dispatchInput.question_no,
                  user_answer: dispatchInput.user_answer,
                },
                requestId: `req-standalone-grade-${questionNo}`,
                timeoutMs: 20_000,
                signal: new AbortController().signal,
                deadlineAt: new Date(Date.now() + 20_000),
                completionWrite: (stored) => completionWrite(stored),
              },
              async (): Promise<GradeDispatchResult> => ({
                operation: 'writing.practiceExercises.grades.create',
                downstreamMs: 1,
                data: {
                  outcome: 'succeeded',
                  score,
                  feedback: 'Clear answer.',
                },
              }),
              (value) => value as GradeDispatchResult,
            )
          ).result,
      );
    const answers = {
      '1': 'A considered answer.',
      '2': 'For example, one idea.',
    };
    await gradeQuestion(1, answers['1'], 8);
    const partial = await submitAttempt.execute({
      owner,
      exerciseId,
      idempotencyKey: 'standalone-attempt-partial',
      requestId: 'req-standalone-attempt-partial',
      signal: new AbortController().signal,
      deadlineAt: new Date(Date.now() + 10_000),
      timeoutMs: 10_000,
      body: { answers },
    });
    expect(partial).toMatchObject({
      status: 'unverified',
      grade_verification: { reasons: { '2': 'missing_grade' } },
    });

    await gradeQuestion(2, answers['2'], 7);
    const complete = await submitAttempt.execute({
      owner,
      exerciseId,
      idempotencyKey: 'standalone-attempt-complete',
      requestId: 'req-standalone-attempt-complete',
      signal: new AbortController().signal,
      deadlineAt: new Date(Date.now() + 10_000),
      timeoutMs: 10_000,
      body: { answers },
    });
    expect(complete).toMatchObject({
      status: 'verified',
      aggregate_tenths: 75,
      verified_score: { aggregate: 7.5 },
    });
    const history = await new ListWritingPracticeAttempts(
      new WritingPracticeExerciseSnapshots(exercises),
      new PostgresWritingPracticeAttemptRepository(client),
    ).execute(owner, exerciseId, {});
    expect(history.attempts.map((attempt) => attempt.attempt_id)).toEqual(
      expect.arrayContaining([complete.attempt_id, partial.attempt_id]),
    );

    await expect(
      new EraseWritingPracticeExercises(exercises).execute(
        { organizationId: ORGANIZATION_ID, endUserId: END_USER_ID },
        10,
      ),
    ).resolves.toEqual({ erased: 1 });
    await expect(
      exercises.findByIdForOwner(owner, exerciseId),
    ).resolves.toBeUndefined();
    const relatedRecords = await pool.query<{
      attempts: string;
      grades: string;
    }>(
      `SELECT
         (SELECT count(*) FROM writing_practice_attempts WHERE exercise_id = $1) AS attempts,
         (SELECT count(*) FROM writing_practice_grades WHERE exercise_id = $1) AS grades`,
      [exerciseId],
    );
    expect(relatedRecords.rows[0]).toEqual({ attempts: '0', grades: '0' });
  });

  it('reopening under a new key keeps one row and the same exercise', async () => {
    const prepared = await completionFor(SESSION_ID, 1, providerResult());
    await completeWith('reopen-first', 'req-reopen-1', prepared);
    await completeWith('reopen-second', 'req-reopen-2', prepared);

    const rows = await pool.query(
      'SELECT exercise_id FROM writing_practice_exercises WHERE organization_id = $1',
      [ORGANIZATION_ID],
    );
    expect(rows.rows).toEqual([{ exercise_id: prepared.exerciseId }]);
  });

  it('rolls the completion back when the descriptor diverges from the stored snapshot', async () => {
    const prepared = await completionFor(SESSION_ID, 1, providerResult());
    await completeWith('divergent-first', 'req-divergent-1', prepared);
    // Built without the hook on purpose: the hook would refuse it first
    // (covered by the service spec). This drives the completion-transaction
    // backstop directly.
    const divergent = await completionFor(
      SESSION_ID,
      1,
      providerResult('A different question.'),
      false,
    );
    // Without the hook the id is drawn fresh; the stored row wins the race.
    expect(divergent.exerciseId).not.toBe(prepared.exerciseId);

    await expect(
      completeWith('divergent-second', 'req-divergent-2', divergent),
    ).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });

    await expect(
      exercises.findByIdForOwner(owner, prepared.exerciseId),
    ).resolves.toMatchObject({
      exercise: [
        {
          questions_no: 1,
          question_text: 'It is ____.',
          correct: ['increasing'],
        },
      ],
    });
    const record = await pool.query(
      `SELECT state FROM idempotency_records
       WHERE organization_id = $1 AND idempotency_key = $2`,
      [ORGANIZATION_ID, 'divergent-second'],
    );
    expect(record.rows).toEqual([{ state: 'pending' }]);
  });

  it('hides the exercise from every other owner', async () => {
    const prepared = await completionFor(SESSION_ID, 1, providerResult());
    await completeWith('owner-scoped', 'req-owner-1', prepared);

    await expect(
      exercises.findByIdForOwner(
        { ...owner, organizationId: OTHER_ORGANIZATION_ID },
        prepared.exerciseId,
      ),
    ).resolves.toBeUndefined();
    await expect(
      exercises.findByIdForOwner(
        { ...owner, endUserId: OTHER_END_USER_ID },
        prepared.exerciseId,
      ),
    ).resolves.toBeUndefined();
    await expect(
      exercises.findByIdForOwner(
        { ...owner, environment: 'production' as const },
        prepared.exerciseId,
      ),
    ).resolves.toBeUndefined();
    await expect(
      exercises.findByOwnerAndSessionIndex(
        { ...owner, endUserId: OTHER_END_USER_ID },
        SESSION_ID,
        1,
      ),
    ).resolves.toBeUndefined();
  });

  it('erases one subject pair and leaves other organizations intact', async () => {
    const first = await completionFor(SESSION_ID, 1, providerResult());
    const second = await completionFor(OTHER_SESSION_ID, 2, providerResult());
    await completeWith('erase-first', 'req-erase-1', first);
    await completeWith('erase-second', 'req-erase-2', second);

    const erase = new EraseWritingPracticeExercises(exercises);
    await expect(
      erase.execute(
        {
          organizationId: OTHER_ORGANIZATION_ID,
          endUserId: END_USER_ID,
        },
        10,
      ),
    ).resolves.toEqual({ erased: 0 });
    await expect(
      erase.execute(
        {
          organizationId: ORGANIZATION_ID,
          endUserId: END_USER_ID,
        },
        10,
      ),
    ).resolves.toEqual({ erased: 2 });
    await expect(
      erase.execute(
        {
          organizationId: ORGANIZATION_ID,
          endUserId: END_USER_ID,
        },
        10,
      ),
    ).resolves.toEqual({ erased: 0 });
    const attempts = await pool.query<{ count: string }>(
      `SELECT count(*) FROM writing_practice_attempts
       WHERE organization_id = $1 AND end_user_id = $2`,
      [ORGANIZATION_ID, END_USER_ID],
    );
    expect(attempts.rows[0]?.count).toBe('0');
    await expect(
      exercises.findByIdForOwner(owner, first.exerciseId),
    ).resolves.toBeUndefined();
  });

  it('submits a gap-filling attempt atomically with its idempotency completion (#2412)', async () => {
    const prepared = await completionFor(SESSION_ID, 1, providerResult());
    await completeWith('attempt-first', 'req-attempt-1', prepared);
    const input = {
      owner,
      exerciseId: prepared.exerciseId,
      idempotencyKey: 'db-attempt-key',
      requestId: 'req-attempt-2',
      signal: new AbortController().signal,
      deadlineAt: new Date(Date.now() + 10_000),
      timeoutMs: 10_000,
      body: {
        answers: { '1': 'increasing' },
        reported_score: { correct_count: 0, total: 1 },
        duration_ms: 500,
      },
    };

    const first = await submitAttempt.execute(input);
    expect(first.verified_score).toEqual({ correct_count: 1, total: 1 });
    const replay = await submitAttempt.execute({
      ...input,
      requestId: 'req-attempt-3',
    });
    expect(replay.attempt_id).toBe(first.attempt_id);

    const rows = await pool.query(
      'SELECT attempt_id, exercise_id, verified_score FROM writing_practice_attempts WHERE organization_id = $1',
      [ORGANIZATION_ID],
    );
    expect(rows.rows).toEqual([
      {
        attempt_id: first.attempt_id,
        exercise_id: prepared.exerciseId,
        verified_score: { correct_count: 1, total: 1 },
      },
    ]);

    // Erasing the exercise cascades to its attempts.
    await exercises.eraseByEndUser(
      {
        organizationId: ORGANIZATION_ID,
        endUserId: END_USER_ID,
      },
      10,
    );
    const afterErase = await pool.query(
      'SELECT attempt_id FROM writing_practice_attempts WHERE organization_id = $1',
      [ORGANIZATION_ID],
    );
    expect(afterErase.rows).toEqual([]);
  });

  it.each(OBJECTIVE_VECTORS.objective.map((vector) => [vector.type, vector]))(
    'stores a verified %s attempt from the retained key (#2413)',
    async (_type, vector) => {
      const prepared = await completionFor(
        SESSION_ID,
        1,
        vectorResult(vector) as never,
      );
      await completeWith(
        `objective-${vector.type}`,
        'req-objective-1',
        prepared,
      );
      const scored = vector.attempts.find(
        (attempt) => attempt.expect.error === undefined,
      ) as (typeof vector.attempts)[number];

      const first = await submitAttempt.execute({
        owner,
        exerciseId: prepared.exerciseId,
        idempotencyKey: `objective-attempt-${vector.type}`,
        requestId: 'req-objective-2',
        signal: new AbortController().signal,
        deadlineAt: new Date(Date.now() + 10_000),
        timeoutMs: 10_000,
        body: { answers: scored.answers },
      });
      expect(first.verified_score).toEqual({
        correct_count: scored.expect.correct_count,
        total: scored.expect.total,
      });

      // Same key and body: the stored result returns, no second row.
      const replay = await submitAttempt.execute({
        owner,
        exerciseId: prepared.exerciseId,
        idempotencyKey: `objective-attempt-${vector.type}`,
        requestId: 'req-objective-3',
        signal: new AbortController().signal,
        deadlineAt: new Date(Date.now() + 10_000),
        timeoutMs: 10_000,
        body: { answers: scored.answers },
      });
      expect(replay.attempt_id).toBe(first.attempt_id);

      // A replay returns the stored result without recalculation: changing
      // the retained key would change a fresh score.
      const retained = await exercises.findByIdForOwner(
        owner,
        prepared.exerciseId,
      );
      if (retained === undefined) throw new Error('stored snapshot is missing');
      await pool.query(
        'UPDATE writing_practice_exercises SET exercise = $2::jsonb WHERE exercise_id = $1',
        [
          prepared.exerciseId,
          JSON.stringify([
            {
              ...(retained.exercise[0] as Record<string, unknown>),
              correct: [],
            },
            ...retained.exercise.slice(1),
          ]),
        ],
      );
      const replayAfterKeyChange = await submitAttempt.execute({
        owner,
        exerciseId: prepared.exerciseId,
        idempotencyKey: `objective-attempt-${vector.type}`,
        requestId: 'req-objective-3b',
        signal: new AbortController().signal,
        deadlineAt: new Date(Date.now() + 10_000),
        timeoutMs: 10_000,
        body: { answers: scored.answers },
      });
      expect(replayAfterKeyChange).toEqual(replay);
      await pool.query(
        'UPDATE writing_practice_exercises SET exercise = $2::jsonb WHERE exercise_id = $1',
        [prepared.exerciseId, JSON.stringify(retained.exercise)],
      );

      // A new intentional attempt leaves the earlier one untouched.
      const second = await submitAttempt.execute({
        owner,
        exerciseId: prepared.exerciseId,
        idempotencyKey: `objective-attempt-${vector.type}-again`,
        requestId: 'req-objective-4',
        signal: new AbortController().signal,
        deadlineAt: new Date(Date.now() + 10_000),
        timeoutMs: 10_000,
        body: { answers: scored.answers },
      });
      expect(second.attempt_id).not.toBe(first.attempt_id);

      const rows = await pool.query<{
        attempt_id: string;
        verified_score: { correct_count: number; total: number };
      }>(
        'SELECT attempt_id, verified_score FROM writing_practice_attempts WHERE organization_id = $1 ORDER BY attempt_id',
        [ORGANIZATION_ID],
      );
      expect(rows.rows).toHaveLength(2);
      const storedFirst = rows.rows.find(
        (row) => row.attempt_id === first.attempt_id,
      );
      expect(storedFirst?.verified_score).toEqual(first.verified_score);
    },
  );

  it('hides another owner attempt and refuses malformed submissions (#2413)', async () => {
    const prepared = await completionFor(
      SESSION_ID,
      1,
      vectorResult(
        OBJECTIVE_VECTORS.objective.find(
          (vector) => vector.type === 'multiple_choice_single',
        ) as (typeof OBJECTIVE_VECTORS.objective)[number],
      ) as never,
    );
    await completeWith('objective-owner', 'req-owner-1', prepared);
    const base = {
      exerciseId: prepared.exerciseId,
      requestId: 'req-owner-2',
      signal: new AbortController().signal,
      deadlineAt: new Date(Date.now() + 10_000),
      timeoutMs: 10_000,
    };

    await expect(
      submitAttempt.execute({
        ...base,
        owner: { ...owner, endUserId: OTHER_END_USER_ID },
        idempotencyKey: 'objective-foreign',
        body: { answers: { '1': 'A' } },
      }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(
      submitAttempt.execute({
        ...base,
        owner,
        idempotencyKey: 'objective-malformed',
        body: { answers: { '1': 'E' } },
      }),
    ).rejects.toMatchObject({ code: 'INVALID_REQUEST' });

    const rows = await pool.query(
      'SELECT attempt_id FROM writing_practice_attempts WHERE organization_id = $1',
      [ORGANIZATION_ID],
    );
    expect(rows.rows).toEqual([]);
  });

  // The transport schema owns the limits (exercises.spec.ts checks 200/201
  // keys, 200/201 items and 2000/2001 characters); this proves the use case
  // also refuses them when it is called directly, without the HTTP boundary.
  it('refuses over-limit answers, keys and strings when called directly (#2413)', async () => {
    const prepared = await completionFor(
      SESSION_ID,
      1,
      vectorResult(OBJECTIVE_VECTORS.objective[0] as never) as never,
    );
    await completeWith('objective-limit', 'req-limit-1', prepared);
    const base = {
      owner,
      exerciseId: prepared.exerciseId,
      requestId: 'req-limit-2',
      signal: new AbortController().signal,
      deadlineAt: new Date(Date.now() + 10_000),
      timeoutMs: 10_000,
    };
    const tooManyKeys = Object.fromEntries(
      Array.from({ length: 201 }, (_, index) => [String(index + 1), 'x']),
    );
    const tooManyItems = { '1': Array.from({ length: 201 }, () => 'A') };
    const tooLongString = { '1': 'x'.repeat(2_001) };

    for (const [index, answers] of [
      tooManyKeys,
      tooManyItems,
      tooLongString,
    ].entries()) {
      await expect(
        submitAttempt.execute({
          ...base,
          idempotencyKey: `objective-limit-${index}`,
          body: { answers },
        }),
      ).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    }
    const rows = await pool.query(
      'SELECT attempt_id FROM writing_practice_attempts WHERE organization_id = $1',
      [ORGANIZATION_ID],
    );
    expect(rows.rows).toEqual([]);
  });

  it('checks ownership before any per-type key or answer logic (#2413)', async () => {
    // One exercise of each retained type, all owned by `owner`; every other
    // owner must receive NOT_FOUND with no attempt stored, whatever the type.
    const types = OBJECTIVE_VECTORS.objective.map((vector) => vector.type);
    for (const [index, vector] of OBJECTIVE_VECTORS.objective.entries()) {
      const prepared = await completionFor(
        SESSION_ID,
        index + 1,
        vectorResult(vector) as never,
      );
      await completeWith(
        `ownership-${vector.type}`,
        `req-ownership-${index}`,
        prepared,
      );
      for (const foreign of [
        { ...owner, organizationId: OTHER_ORGANIZATION_ID },
        { ...owner, endUserId: OTHER_END_USER_ID },
        { ...owner, environment: 'production' as const },
      ]) {
        await expect(
          submitAttempt.execute({
            owner: foreign,
            exerciseId: prepared.exerciseId,
            idempotencyKey: `ownership-${vector.type}-${foreign.endUserId}-${foreign.organizationId}-${foreign.environment}`,
            requestId: `req-foreign-${index}`,
            signal: new AbortController().signal,
            deadlineAt: new Date(Date.now() + 10_000),
            timeoutMs: 10_000,
            body: { answers: { '1': 'x' } },
          }),
        ).rejects.toMatchObject({ code: 'NOT_FOUND' });
      }
    }
    expect(types).toHaveLength(6);
    const rows = await pool.query(
      'SELECT attempt_id FROM writing_practice_attempts WHERE organization_id = $1',
      [ORGANIZATION_ID],
    );
    expect(rows.rows).toEqual([]);
  });
  async function prepareShortExercise(): Promise<string> {
    const prepared = await completionFor(
      SESSION_ID,
      1,
      providerResult('short_writing'),
    );
    await completeWith('short-exercise', 'req-short-exercise', prepared);
    return prepared.exerciseId;
  }

  async function insertGrade(
    exerciseId: string,
    gradeId: string,
    answer: string,
    createdAt: string,
    overrides: { outcome?: string; score?: number | null } = {},
  ): Promise<void> {
    const outcome = overrides.outcome ?? 'succeeded';
    await pool.query(
      `INSERT INTO writing_practice_grades (
         grade_id, exercise_id, environment, organization_id, end_user_id,
         question_no, answer_sha256, outcome, score, feedback, error_code,
         error_retryable, created_at
       ) VALUES ($1, $2, 'sandbox', $3, $4, 1, $5, $6, $7, $8, $9, $10, $11)`,
      [
        gradeId,
        exerciseId,
        ORGANIZATION_ID,
        END_USER_ID,
        createHash('sha256').update(answer, 'utf8').digest('hex'),
        outcome,
        overrides.score === undefined ? 8 : overrides.score,
        outcome === 'succeeded' ? 'Clear answer.' : null,
        outcome === 'succeeded' ? null : 'AI_SERVICE_TIMEOUT',
        outcome === 'succeeded' ? null : true,
        createdAt,
      ],
    );
  }

  function shortInput(exerciseId: string, answer: string, key: string) {
    return {
      owner,
      exerciseId,
      idempotencyKey: key,
      requestId: `req-${key}`,
      signal: new AbortController().signal,
      deadlineAt: new Date(Date.now() + 10_000),
      timeoutMs: 10_000,
      body: { answers: { '1': answer } },
    };
  }

  it('selects the newest eligible grade and replays the same key', async () => {
    const exerciseId = await prepareShortExercise();
    const answer = 'A complete sentence.';
    await insertGrade(
      exerciseId,
      'grade-old',
      answer,
      '2020-01-01T00:00:00.000Z',
      {
        score: 6,
      },
    );
    await insertGrade(
      exerciseId,
      'grade-new',
      answer,
      '2020-01-02T00:00:00.000Z',
      {
        score: 8,
      },
    );

    const first = await submitAttempt.execute(
      shortInput(exerciseId, answer, 'select-key'),
    );
    expect(first).toMatchObject({
      status: 'verified',
      aggregate_tenths: 80,
      grade_verification: { selected_grade_ids: { '1': 'grade-new' } },
    });

    const replay = await submitAttempt.execute({
      ...shortInput(exerciseId, answer, 'select-key'),
      requestId: 'req-select-replay',
    });
    // ADR-0254 decisions 13 and 16: the first response equals every replay for every data
    // field, and neither carries the subject stamp, which only the persisted
    // body holds. The envelope's downstream_ms is the documented exception.
    expect(first).not.toHaveProperty('end_user_id');
    expect(replay).toEqual(first);
  });

  it('keeps the End-User ID in a stored grade replay body', async () => {
    const service = new IdempotencyService(idempotency);
    const result = await service.execute(
      {
        organizationId: ORGANIZATION_ID,
        operation: 'writing.practiceExercises.grades.create',
        environment: 'sandbox' as const,
        idempotencyKey: 'grade-replay-subject',
        actorId: END_USER_ID,
        requestBody: { exercise_id: 'exercise-1' },
        requestId: 'req-grade-replay',
        timeoutMs: 10_000,
        signal: new AbortController().signal,
        deadlineAt: new Date(Date.now() + 10_000),
        completionWrite: () => () =>
          Promise.resolve({ data: { outcome: 'succeeded' } }),
      },
      () => Promise.resolve({ data: { outcome: 'succeeded' } }),
      () => ({ data: { outcome: 'succeeded' } }),
    );
    expect(result.replay).toBe(false);

    // Subject erasure finds this replay by response_body ->> 'end_user_id'
    // (docs/privacy/personal-data-inventory.md, #2259).
    const stored = await pool.query<{ response_body: unknown }>(
      `SELECT response_body FROM idempotency_records
        WHERE organization_id = $1 AND idempotency_key = $2`,
      [ORGANIZATION_ID, 'grade-replay-subject'],
    );
    expect(stored.rows[0]?.response_body).toMatchObject({
      end_user_id: END_USER_ID,
    });
  });

  it('creates a new attempt for a new key and selects a newer grade', async () => {
    const exerciseId = await prepareShortExercise();
    const answer = 'A complete sentence.';
    await insertGrade(
      exerciseId,
      'grade-first',
      answer,
      '2020-01-01T00:00:00.000Z',
      {
        score: 6,
      },
    );
    const first = await submitAttempt.execute(
      shortInput(exerciseId, answer, 'regrade-1'),
    );
    await insertGrade(
      exerciseId,
      'grade-second',
      answer,
      '2020-01-02T00:00:00.000Z',
      {
        score: 10,
      },
    );
    const second = await submitAttempt.execute(
      shortInput(exerciseId, answer, 'regrade-2'),
    );

    expect(first.attempt_id).not.toBe(second.attempt_id);
    expect(first.grade_verification).toMatchObject({
      selected_grade_ids: { '1': 'grade-first' },
    });
    expect(second.grade_verification).toMatchObject({
      selected_grade_ids: { '1': 'grade-second' },
    });
    expect(second.aggregate_tenths).toBe(100);

    const rows = await pool.query(
      'SELECT attempt_id FROM writing_practice_attempts WHERE organization_id = $1',
      [ORGANIZATION_ID],
    );
    expect(rows.rows).toHaveLength(2);
  });

  it('is unverified after an edited answer or a failed newest grade', async () => {
    const exerciseId = await prepareShortExercise();
    await insertGrade(
      exerciseId,
      'grade-edited',
      'original answer',
      '2020-01-01T00:00:00.000Z',
    );
    const edited = await submitAttempt.execute(
      shortInput(exerciseId, 'edited answer', 'edited-key'),
    );
    expect(edited).toMatchObject({
      status: 'unverified',
      verified_score: null,
      aggregate_tenths: null,
      grade_verification: { reasons: { '1': 'missing_grade' } },
    });

    await insertGrade(
      exerciseId,
      'grade-failed',
      'edited answer',
      '2020-01-02T00:00:00.000Z',
      { outcome: 'failed', score: null },
    );
    const failed = await submitAttempt.execute(
      shortInput(exerciseId, 'edited answer', 'failed-key'),
    );
    expect(failed).toMatchObject({
      status: 'unverified',
      grade_verification: { reasons: { '1': 'grade_failed' } },
    });
  });

  it('does not select a grade committed after the attempt transaction', async () => {
    const exerciseId = await prepareShortExercise();
    const answer = 'A complete sentence.';
    // A second transaction writes the matching grade and holds it
    // uncommitted while the attempt runs: a row the attempt cannot see is a
    // row it cannot select (ADR-0254 decision 16).
    const writer = await pool.connect();
    await writer.query('BEGIN');
    await writer.query(
      `INSERT INTO writing_practice_grades (
         grade_id, exercise_id, environment, organization_id, end_user_id,
         question_no, answer_sha256, outcome, score, feedback, created_at
       ) VALUES ('grade-concurrent', $1, 'sandbox', $2, $3, 1, $4,
         'succeeded', 8, 'Clear answer.', clock_timestamp())`,
      [
        exerciseId,
        ORGANIZATION_ID,
        END_USER_ID,
        createHash('sha256').update(answer, 'utf8').digest('hex'),
      ],
    );
    try {
      const result = await submitAttempt.execute(
        shortInput(exerciseId, answer, 'concurrent-key'),
      );
      expect(result.status).toBe('unverified');
      expect(result.grade_verification).toMatchObject({
        selected_grade_ids: {},
        reasons: { '1': 'missing_grade' },
      });
    } finally {
      await writer.query('ROLLBACK');
      writer.release();
    }
  });

  it('does not select a grade that commits before the candidate select but after the old boundary point', async () => {
    const exerciseId = await prepareShortExercise();
    const answer = 'A complete sentence.';
    const answerSha256 = createHash('sha256')
      .update(answer, 'utf8')
      .digest('hex');
    const realGrades = new PostgresWritingPracticeGradeRepository(client);
    const realAttempts = new PostgresWritingPracticeAttemptRepository(client);
    let boundaryRead = false;
    let boundarySeen!: () => void;
    const boundarySignal = new Promise<void>((resolve) => {
      boundarySeen = resolve;
    });
    let lateGradeCommitted!: () => void;
    const lateGrade = new Promise<void>((resolve) => {
      lateGradeCommitted = resolve;
    });
    // The barrier is at the port: the clock signals once it has read the
    // boundary, and a candidate select that runs after that read waits for
    // the late grade to commit. A select that runs first (the fixed order)
    // never waits, so the test discriminates by ordering, not by timing.
    const grades: WritingPracticeGradeRepositoryPort = {
      insertGrade: (transaction, grade) =>
        realGrades.insertGrade(transaction, grade),
      recordFailedGrade: (grade) => realGrades.recordFailedGrade(grade),
      eraseByEndUser: (subject, limit) =>
        realGrades.eraseByEndUser(subject, limit),
      countByEndUser: (subject) => realGrades.countByEndUser(subject),
      findCandidatesForAttempt: async (owner, exercise, transaction) => {
        if (boundaryRead) await lateGrade;
        return realGrades.findCandidatesForAttempt(
          owner,
          exercise,
          transaction,
        );
      },
    };
    const attempts: WritingPracticeAttemptRepositoryPort = {
      insertAttempt: (transaction, attempt) =>
        realAttempts.insertAttempt(transaction, attempt),
      listForExercise: (owner, exercise, after, limit) =>
        realAttempts.listForExercise(owner, exercise, after, limit),
      eraseByEndUser: (subject, limit) =>
        realAttempts.eraseByEndUser(subject, limit),
      countByEndUser: (subject) => realAttempts.countByEndUser(subject),
      lockExerciseForSessionAttempt: (transaction, owner, exercise) =>
        realAttempts.lockExerciseForSessionAttempt(
          transaction,
          owner,
          exercise,
        ),
      oldestSessionAttemptAtLimit: (transaction, exercise, since, limit) =>
        realAttempts.oldestSessionAttemptAtLimit(
          transaction,
          exercise,
          since,
          limit,
        ),
      now: async (transaction) => {
        const value = await realAttempts.now(transaction);
        boundaryRead = true;
        boundarySeen();
        return value;
      },
    };
    const service = new WritingPracticeAttemptRecorder(
      new IdempotencyService(idempotency),
      new WritingPracticeExerciseSnapshots(exercises),
      attempts,
      grades,
    );

    const submission = service.execute(
      shortInput(exerciseId, answer, 'boundary-key'),
    );
    await boundarySignal;
    // Commits after the boundary read; the old order selects it next.
    await pool.query(
      `INSERT INTO writing_practice_grades (
         grade_id, exercise_id, environment, organization_id, end_user_id,
         question_no, answer_sha256, outcome, score, feedback, created_at
       ) VALUES ('grade-late', $1, 'sandbox', $2, $3, 1, $4,
         'succeeded', 8, 'Clear answer.', clock_timestamp())`,
      [exerciseId, ORGANIZATION_ID, END_USER_ID, answerSha256],
    );
    lateGradeCommitted();

    const result = await submission;
    expect(result.status).toBe('unverified');
    expect(result.grade_verification).toMatchObject({
      selected_grade_ids: {},
      reasons: { '1': 'missing_grade' },
    });
  });

  it('grades a failed key again and stores the success through real idempotency', async () => {
    const exerciseId = await prepareShortExercise();
    const answer = 'A complete sentence.';
    const grades = new PostgresWritingPracticeGradeRepository(client);
    const recorder = new RecordWritingPracticeGrade(
      grades,
      new WritingPracticeExerciseSnapshots(exercises),
    );
    const key = 'db-fail-then-success';
    const requestBody = { exercise_id: exerciseId, question_no: 1 };
    const attempt = async (
      result:
        | {
            operation: string;
            downstreamMs: number;
            data: { outcome: 'succeeded'; score: number; feedback: string };
          }
        | Error,
    ) =>
      recorder.run(
        {
          owner,
          exerciseId,
          questionNo: 1,
          userAnswer: answer,
          idempotencyKey: key,
        },
        (_dispatchInput, completionWrite) =>
          new IdempotencyService(idempotency).execute(
            {
              organizationId: ORGANIZATION_ID,
              operation: 'writing.practiceExercises.grades.create',
              environment: 'sandbox' as const,
              idempotencyKey: key,
              actorId: END_USER_ID,
              requestBody,
              requestId: 'req-fail-then-success',
              timeoutMs: 10_000,
              signal: new AbortController().signal,
              deadlineAt: new Date(Date.now() + 10_000),
              completionWrite,
            },
            () =>
              result instanceof Error
                ? Promise.reject(result)
                : Promise.resolve(result),
            (value) => value,
          ),
      );

    await expect(
      attempt(
        new AppError({
          code: 'AI_SERVICE_TIMEOUT',
          message: 'provider timed out',
          retryable: true,
        }),
      ),
    ).rejects.toMatchObject({ code: 'AI_SERVICE_TIMEOUT' });
    await expect(
      attempt({
        operation: 'writing.practiceExercises.grades.create',
        downstreamMs: 120,
        data: { outcome: 'succeeded', score: 8, feedback: 'Clear answer.' },
      }),
    ).resolves.toMatchObject({ result: { data: { outcome: 'succeeded' } } });

    const rows = await pool.query<{
      outcome: string;
      error_code: string | null;
    }>(
      `SELECT outcome, error_code FROM writing_practice_grades
        WHERE exercise_id = $1 ORDER BY outcome`,
      [exerciseId],
    );
    expect(rows.rows).toEqual([
      { outcome: 'failed', error_code: 'AI_SERVICE_TIMEOUT' },
      { outcome: 'succeeded', error_code: null },
    ]);
  });

  it('creates a second grade when a key is reused after its record expired', async () => {
    const exerciseId = await prepareShortExercise();
    const answer = 'A complete sentence.';
    const recorder = new RecordWritingPracticeGrade(
      new PostgresWritingPracticeGradeRepository(client),
      new WritingPracticeExerciseSnapshots(exercises),
    );
    const key = 'db-expired-key';
    const gradeWith = (feedback: string, requestId: string) =>
      recorder.run(
        {
          owner,
          exerciseId,
          questionNo: 1,
          userAnswer: answer,
          idempotencyKey: key,
        },
        (_dispatchInput, completionWrite) =>
          new IdempotencyService(idempotency).execute(
            {
              organizationId: ORGANIZATION_ID,
              operation: 'writing.practiceExercises.grades.create',
              environment: 'sandbox' as const,
              idempotencyKey: key,
              actorId: END_USER_ID,
              requestBody: { exercise_id: exerciseId, question_no: 1 },
              requestId,
              timeoutMs: 10_000,
              signal: new AbortController().signal,
              deadlineAt: new Date(Date.now() + 10_000),
              completionWrite,
            },
            async () => ({
              operation: 'writing.practiceExercises.grades.create',
              downstreamMs: 120,
              data: { outcome: 'succeeded' as const, score: 8, feedback },
            }),
            (value) => value,
          ),
      );

    await gradeWith('First answer.', 'req-expired-1');
    // The 24-hour retention window has passed: the next reuse reclaims the
    // record and dispatches again, so its grade must not collide with the
    // first one's ID.
    await pool.query(
      `UPDATE idempotency_records SET expires_at = now() - interval '1 second'
        WHERE organization_id = $1 AND idempotency_key = $2`,
      [ORGANIZATION_ID, key],
    );
    await expect(
      gradeWith('Regraded answer.', 'req-expired-2'),
    ).resolves.toMatchObject({
      result: { data: { outcome: 'succeeded' } },
    });

    const rows = await pool.query<{ grade_id: string; feedback: string }>(
      `SELECT grade_id, feedback FROM writing_practice_grades
        WHERE exercise_id = $1 ORDER BY created_at`,
      [exerciseId],
    );
    expect(rows.rows).toHaveLength(2);
    expect(rows.rows.map((row) => row.feedback)).toEqual([
      'First answer.',
      'Regraded answer.',
    ]);
  });

  it('denies another owner and stores nothing', async () => {
    const exerciseId = await prepareShortExercise();
    const attemptsBefore = await pool.query(
      'SELECT attempt_id FROM writing_practice_attempts WHERE organization_id = $1',
      [ORGANIZATION_ID],
    );

    await expect(
      submitAttempt.execute({
        ...shortInput(exerciseId, 'answer', 'foreign-key'),
        owner: { ...owner, organizationId: OTHER_ORGANIZATION_ID },
      }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });

    const attemptsAfter = await pool.query(
      'SELECT attempt_id FROM writing_practice_attempts WHERE organization_id = $1',
      [ORGANIZATION_ID],
    );
    expect(attemptsAfter.rows).toEqual(attemptsBefore.rows);
  });

  it.each([
    ['session is null', null, 1],
    ['exercise index is null', '33333333-3333-4333-8333-333333333333', null],
  ] as const)(
    'rejects an exercise row where only one session field is set (%s)',
    async (_label, sessionId, exerciseIndex) => {
      await expect(
        pool.query(
          `INSERT INTO writing_practice_exercises (
             exercise_id, environment, organization_id, end_user_id,
             session_id, exercise_index, meta, exercise, planned_types
           ) VALUES ($1, 'sandbox', $2, $3, $4, $5, '{}', '[]', '[]')`,
          [
            '33333333-3333-4333-8333-333333333334',
            ORGANIZATION_ID,
            END_USER_ID,
            sessionId,
            exerciseIndex,
          ],
        ),
      ).rejects.toMatchObject({
        constraint: 'writing_practice_exercises_scope_shape_check',
      });
    },
  );
});
