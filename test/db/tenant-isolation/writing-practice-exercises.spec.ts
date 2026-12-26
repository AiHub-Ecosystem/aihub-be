import type { Pool } from 'pg';

import { PostgresWritingPracticeExerciseRepository } from '@/modules/writing/grading/infrastructure/postgres-writing-practice-exercise.repository';
import { createTestPool, testDatabaseUrl } from '../shared/database';
import { createFixturePrismaClient } from '../shared/fixture-prisma-client';
import { ORGANIZATION_A, ORGANIZATION_B, SHARED_SUBJECT } from './fixtures';

// Retained practice exercises (#2411) are owner-scoped by (Environment,
// Organization, End-User ID): another tenant reads nothing and erases
// nothing. Rows are seeded directly; the repository is real.

const EXERCISE_ID = '123e4567-e89b-52d3-a456-426614174000';
const STANDALONE_EXERCISE_ID = '123e4567-e89b-52d3-a456-426614174005';
const EXERCISE_ID_2 = '123e4567-e89b-52d3-a456-426614174001';
const EXERCISE_ID_3 = '123e4567-e89b-52d3-a456-426614174002';
const OTHER_ORGANIZATION_EXERCISE_ID = '123e4567-e89b-52d3-a456-426614174003';
const OTHER_END_USER_EXERCISE_ID = '123e4567-e89b-52d3-a456-426614174004';
const SESSION_ID = '11111111-1111-4111-8111-111111111111';
const ownerA = {
  environment: 'sandbox' as const,
  organizationId: ORGANIZATION_A,
  endUserId: SHARED_SUBJECT,
};

let pool: Pool;
let client: ReturnType<typeof createFixturePrismaClient>;
let exercises: PostgresWritingPracticeExerciseRepository;

beforeAll(() => {
  client = createFixturePrismaClient(testDatabaseUrl());
  pool = createTestPool();
  exercises = new PostgresWritingPracticeExerciseRepository(client);
});

afterAll(async () => {
  await pool.query(
    'DELETE FROM writing_practice_exercises WHERE organization_id = ANY($1)',
    [[ORGANIZATION_A, ORGANIZATION_B]],
  );
  await client.close();
  await pool.end();
});

beforeEach(async () => {
  await pool.query(
    'DELETE FROM writing_practice_exercises WHERE organization_id = ANY($1)',
    [[ORGANIZATION_A, ORGANIZATION_B]],
  );
  await pool.query(
    `INSERT INTO writing_practice_exercises (
       exercise_id, environment, organization_id, end_user_id, session_id,
       exercise_index, meta, exercise, planned_types
     ) VALUES ($1, 'sandbox', $2, $3, $4, 1, $5, $6, $7)`,
    [
      EXERCISE_ID,
      ORGANIZATION_A,
      SHARED_SUBJECT,
      SESSION_ID,
      JSON.stringify({ id: 'provider-1', type: 'gap_filling' }),
      JSON.stringify([{ questions_no: 1, question_text: 'It is ____.' }]),
      JSON.stringify(['gap_filling']),
    ],
  );
  await pool.query(
    `INSERT INTO writing_practice_exercises (
       exercise_id, environment, organization_id, end_user_id, session_id,
       exercise_index, meta, exercise, planned_types
     ) VALUES ($1, 'sandbox', $2, $3, NULL, NULL, $4, $5, '[]')`,
    [
      STANDALONE_EXERCISE_ID,
      ORGANIZATION_A,
      SHARED_SUBJECT,
      JSON.stringify({ id: 'provider-long', type: 'long_writing' }),
      JSON.stringify([{ questions_no: 1 }]),
    ],
  );
});

describe('writing practice exercises tenant isolation', () => {
  it('reads the exercise back for its owner', async () => {
    await expect(
      exercises.findByIdForOwner(ownerA, EXERCISE_ID),
    ).resolves.toMatchObject({
      exerciseId: EXERCISE_ID,
      sessionId: SESSION_ID,
    });
    await expect(
      exercises.findByIdForOwner(ownerA, STANDALONE_EXERCISE_ID),
    ).resolves.toMatchObject({ exerciseId: STANDALONE_EXERCISE_ID });
  });

  it.each([
    ['organization', { ...ownerA, organizationId: ORGANIZATION_B }],
    ['end user', { ...ownerA, endUserId: 'another-subject' }],
    ['environment', { ...ownerA, environment: 'production' as const }],
  ] as const)('hides the exercise from another %s', async (_label, owner) => {
    await expect(
      exercises.findByIdForOwner(owner, EXERCISE_ID),
    ).resolves.toBeUndefined();
    await expect(
      exercises.findByOwnerAndSessionIndex(owner, SESSION_ID, 1),
    ).resolves.toBeUndefined();
    await expect(
      exercises.findByIdForOwner(owner, STANDALONE_EXERCISE_ID),
    ).resolves.toBeUndefined();
  });

  it('erases only the subject pair it is given', async () => {
    await expect(
      exercises.eraseByEndUser(
        {
          organizationId: ORGANIZATION_B,
          endUserId: SHARED_SUBJECT,
        },
        10,
      ),
    ).resolves.toBe(0);
    await expect(
      exercises.eraseByEndUser(
        {
          organizationId: ORGANIZATION_A,
          endUserId: 'another-subject',
        },
        10,
      ),
    ).resolves.toBe(0);
    await expect(
      exercises.findByIdForOwner(ownerA, EXERCISE_ID),
    ).resolves.toMatchObject({ exerciseId: EXERCISE_ID });
    await expect(
      exercises.findByIdForOwner(ownerA, STANDALONE_EXERCISE_ID),
    ).resolves.toMatchObject({ exerciseId: STANDALONE_EXERCISE_ID });

    await expect(
      exercises.eraseByEndUser(
        {
          organizationId: ORGANIZATION_A,
          endUserId: SHARED_SUBJECT,
        },
        10,
      ),
    ).resolves.toBe(2);
  });

  it('erases the subject in bounded stable batches and preserves other subjects', async () => {
    const rows = [
      [
        EXERCISE_ID_2,
        ORGANIZATION_A,
        SHARED_SUBJECT,
        '22222222-2222-4222-8222-222222222222',
      ],
      [
        EXERCISE_ID_3,
        ORGANIZATION_A,
        SHARED_SUBJECT,
        '33333333-3333-4333-8333-333333333333',
      ],
      [
        OTHER_ORGANIZATION_EXERCISE_ID,
        ORGANIZATION_B,
        SHARED_SUBJECT,
        '44444444-4444-4444-8444-444444444444',
      ],
      [
        OTHER_END_USER_EXERCISE_ID,
        ORGANIZATION_A,
        'another-subject',
        '55555555-5555-4555-8555-555555555555',
      ],
    ] as const;
    for (const [exerciseId, organizationId, endUserId, sessionId] of rows) {
      await pool.query(
        `INSERT INTO writing_practice_exercises (
           exercise_id, environment, organization_id, end_user_id, session_id,
           exercise_index, meta, exercise, planned_types
         ) VALUES ($1, 'sandbox', $2, $3, $4, 1, '{}', '[]', '[]')`,
        [exerciseId, organizationId, endUserId, sessionId],
      );
    }

    const subject = {
      organizationId: ORGANIZATION_A,
      endUserId: SHARED_SUBJECT,
    };
    await expect(exercises.eraseByEndUser(subject, 2)).resolves.toBe(2);
    await expect(exercises.eraseByEndUser(subject, 2)).resolves.toBe(2);
    await expect(exercises.eraseByEndUser(subject, 2)).resolves.toBe(0);

    const survivors = await pool.query<{
      exercise_id: string;
      organization_id: string;
      end_user_id: string;
    }>(
      `SELECT exercise_id, organization_id, end_user_id
         FROM writing_practice_exercises
        WHERE organization_id = ANY($1)
        ORDER BY exercise_id`,
      [[ORGANIZATION_A, ORGANIZATION_B]],
    );
    expect(survivors.rows).toEqual([
      {
        exercise_id: OTHER_ORGANIZATION_EXERCISE_ID,
        organization_id: ORGANIZATION_B,
        end_user_id: SHARED_SUBJECT,
      },
      {
        exercise_id: OTHER_END_USER_EXERCISE_ID,
        organization_id: ORGANIZATION_A,
        end_user_id: 'another-subject',
      },
    ]);
  });
});
