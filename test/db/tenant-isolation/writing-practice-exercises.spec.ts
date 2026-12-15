import type { Pool } from 'pg';

import { PostgresWritingPracticeExerciseRepository } from '@/modules/writing/grading/infrastructure/postgres-writing-practice-exercise.repository';
import { createTestPool, testDatabaseUrl } from '../shared/database';
import { createFixturePrismaClient } from '../shared/fixture-prisma-client';
import { ORGANIZATION_A, ORGANIZATION_B, SHARED_SUBJECT } from './fixtures';

// Retained practice exercises (#2411) are owner-scoped by (Environment,
// Organization, End-User ID): another tenant reads nothing and erases
// nothing. Rows are seeded directly; the repository is real.

const EXERCISE_ID = '123e4567-e89b-52d3-a456-426614174000';
const SESSION_ID = '11111111-1111-4111-8111-111111111111';
const ownerA = {
  environment: 'sandbox',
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
});

describe('writing practice exercises tenant isolation', () => {
  it('reads the exercise back for its owner', async () => {
    await expect(
      exercises.findByIdForOwner(ownerA, EXERCISE_ID),
    ).resolves.toMatchObject({
      exerciseId: EXERCISE_ID,
      sessionId: SESSION_ID,
    });
  });

  it.each([
    ['organization', { ...ownerA, organizationId: ORGANIZATION_B }],
    ['end user', { ...ownerA, endUserId: 'another-subject' }],
    ['environment', { ...ownerA, environment: 'production' }],
  ] as const)('hides the exercise from another %s', async (_label, owner) => {
    await expect(
      exercises.findByIdForOwner(owner, EXERCISE_ID),
    ).resolves.toBeUndefined();
    await expect(
      exercises.findByOwnerAndSessionIndex(owner, SESSION_ID, 1),
    ).resolves.toBeUndefined();
  });

  it('erases only the subject pair it is given', async () => {
    await expect(
      exercises.eraseByEndUser({
        organizationId: ORGANIZATION_B,
        endUserId: SHARED_SUBJECT,
      }),
    ).resolves.toBe(0);
    await expect(
      exercises.eraseByEndUser({
        organizationId: ORGANIZATION_A,
        endUserId: 'another-subject',
      }),
    ).resolves.toBe(0);
    await expect(
      exercises.findByIdForOwner(ownerA, EXERCISE_ID),
    ).resolves.toMatchObject({ exerciseId: EXERCISE_ID });

    await expect(
      exercises.eraseByEndUser({
        organizationId: ORGANIZATION_A,
        endUserId: SHARED_SUBJECT,
      }),
    ).resolves.toBe(1);
  });
});
