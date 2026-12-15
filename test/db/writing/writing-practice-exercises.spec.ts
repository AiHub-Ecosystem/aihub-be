import type { Pool } from 'pg';

import { PostgresIdempotencyRepository } from '@/modules/idempotency/infrastructure/postgres-idempotency.repository';
import { deriveWritingPracticeExerciseId } from '@/modules/writing/grading/application/writing-practice-exercise-identity';
import { WritingPracticeExerciseSnapshots } from '@/modules/writing/grading/application/writing-practice-exercise.service';
import { PostgresWritingPracticeExerciseRepository } from '@/modules/writing/grading/infrastructure/postgres-writing-practice-exercise.repository';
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
const ACTOR_SCOPE = 'sandbox:learner-42';
const FINGERPRINT = 'ab'.repeat(32);

const owner = {
  environment: 'sandbox',
  organizationId: ORGANIZATION_ID,
  endUserId: END_USER_ID,
};

let pool: Pool;
let client: ReturnType<typeof createFixturePrismaClient>;
let exercises: PostgresWritingPracticeExerciseRepository;
let idempotency: PostgresIdempotencyRepository;

beforeAll(() => {
  client = createFixturePrismaClient(testDatabaseUrl());
  pool = createTestPool();
  exercises = new PostgresWritingPracticeExerciseRepository(client);
  idempotency = new PostgresIdempotencyRepository(client);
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
  return {
    data: {
      meta: {
        id: 'provider-1',
        type: 'gap_filling',
        instruction: 'Fill the gaps.',
      },
      exercise: [
        {
          questions_no: 1,
          question_text: questionText,
          correct: ['increasing'],
        },
      ],
      planned_types: ['gap_filling', 'short_writing', 'reorder'],
    },
  };
}

interface PreparedCompletion {
  readonly exerciseId: string;
  readonly write: (transaction: unknown) => Promise<void>;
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
    exerciseId: deriveWritingPracticeExerciseId(
      owner,
      sessionId,
      exerciseIndex,
    ),
    write: hooks.completionWrite(result),
  };
}

async function completeWith(
  key: string,
  requestId: string,
  prepared: PreparedCompletion,
): Promise<void> {
  const reservation = await idempotency.reserve({
    organizationId: ORGANIZATION_ID,
    operation: OPERATION,
    actorScope: ACTOR_SCOPE,
    idempotencyKey: key,
    fingerprintHex: FINGERPRINT,
    requestId,
    expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
  });
  if (reservation.kind !== 'claimed')
    throw new Error('fixture key was not claimed');
  await idempotency.complete({
    organizationId: ORGANIZATION_ID,
    operation: OPERATION,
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
    expect(divergent.exerciseId).toBe(prepared.exerciseId);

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
        { ...owner, environment: 'production' },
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
      erase.execute({
        organizationId: OTHER_ORGANIZATION_ID,
        endUserId: END_USER_ID,
      }),
    ).resolves.toEqual({ erased: 0 });
    await expect(
      erase.execute({
        organizationId: ORGANIZATION_ID,
        endUserId: END_USER_ID,
      }),
    ).resolves.toEqual({ erased: 2 });
    await expect(
      erase.execute({
        organizationId: ORGANIZATION_ID,
        endUserId: END_USER_ID,
      }),
    ).resolves.toEqual({ erased: 0 });
    await expect(
      exercises.findByIdForOwner(owner, first.exerciseId),
    ).resolves.toBeUndefined();
  });
});
