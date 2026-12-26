import type { AihubEnvironment } from '@/common/request-context/aihub-environment';
import type { Pool } from 'pg';

import { PostgresWritingPracticeAttemptRepository } from '@/modules/writing/grading/infrastructure/postgres-writing-practice-attempt.repository';
import { PostgresWritingPracticeGradeRepository } from '@/modules/writing/grading/infrastructure/postgres-writing-practice-grade.repository';
import { createTestPool, testDatabaseUrl } from '../shared/database';
import { createFixturePrismaClient } from '../shared/fixture-prisma-client';

// Retained practice history and subject erasure (#2415, ADR-0254 decisions
// 21 and 24): the keyset order is decided by Postgres, and the erasure
// predicates run against real rows in both stored shapes.

const ORGANIZATION_ID = 'org_attempt_history';
const OTHER_ORGANIZATION_ID = 'org_attempt_history_other';
const END_USER_ID = 'learner-history';
const OTHER_END_USER_ID = 'learner-history-other';
const EXERCISE_ID = 'exercise-history-sandbox';
const OTHER_ORG_EXERCISE_ID = 'exercise-history-other-org';
const PRODUCTION_EXERCISE_ID = 'exercise-history-production';

const owner = {
  environment: 'sandbox' as const,
  organizationId: ORGANIZATION_ID,
  endUserId: END_USER_ID,
} as const;

let pool: Pool;
let client: ReturnType<typeof createFixturePrismaClient>;
let attempts: PostgresWritingPracticeAttemptRepository;
let grades: PostgresWritingPracticeGradeRepository;

beforeAll(() => {
  client = createFixturePrismaClient(testDatabaseUrl());
  pool = createTestPool();
  attempts = new PostgresWritingPracticeAttemptRepository(client);
  grades = new PostgresWritingPracticeGradeRepository(client);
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
});

async function insertExercise(
  exerciseId: string,
  exerciseOwner: {
    environment: AihubEnvironment;
    organizationId: string;
    endUserId: string;
  },
): Promise<void> {
  await pool.query(
    `INSERT INTO writing_practice_exercises (
       exercise_id, environment, organization_id, end_user_id,
       session_id, exercise_index, meta, exercise, planned_types
     ) VALUES ($1, $2, $3, $4, 'session-history', 1,
       '{"id":"provider-1","type":"gap_filling","instruction":"Fill."}',
       '[{"questions_no":1,"question_text":"It is ____.","correct":["increasing"]}]',
       '["gap_filling"]')`,
    [
      exerciseId,
      exerciseOwner.environment,
      exerciseOwner.organizationId,
      exerciseOwner.endUserId,
    ],
  );
}

async function insertAttempt(input: {
  attemptId: string;
  exerciseId: string;
  exerciseOwner: {
    environment: AihubEnvironment;
    organizationId: string;
    endUserId: string;
  };
  serverReceiptTime: string;
  verifiedScore?: { correct_count: number; total: number } | null;
  status?: 'verified' | 'unverified';
}): Promise<void> {
  await pool.query(
    `INSERT INTO writing_practice_attempts (
       attempt_id, exercise_id, environment, organization_id, end_user_id,
       answers_format, answers, reported_score, verified_score,
       duration_ms, completed_at, server_receipt_time, status
     ) VALUES ($1, $2, $3, $4, $5, 'by-question-number',
       '{"1":"increasing"}', '{"correct_count":0,"total":1}', $6::jsonb,
       500, '2020-01-01T00:00:00.000Z', $7::timestamptz, $8)`,
    [
      input.attemptId,
      input.exerciseId,
      input.exerciseOwner.environment,
      input.exerciseOwner.organizationId,
      input.exerciseOwner.endUserId,
      input.verifiedScore === undefined
        ? '{"correct_count":1,"total":1}'
        : input.verifiedScore === null
          ? null
          : JSON.stringify(input.verifiedScore),
      input.serverReceiptTime,
      input.status ?? 'verified',
    ],
  );
}

async function insertGrade(input: {
  gradeId: string;
  exerciseId: string;
  exerciseOwner: {
    environment: AihubEnvironment;
    organizationId: string;
    endUserId: string;
  };
}): Promise<void> {
  await pool.query(
    `INSERT INTO writing_practice_grades (
       grade_id, exercise_id, environment, organization_id, end_user_id,
       question_no, answer_sha256, outcome, score, feedback, created_at
     ) VALUES ($1, $2, $3, $4, $5, 1, $6, 'succeeded', 8, 'Clear answer.',
       clock_timestamp())`,
    [
      input.gradeId,
      input.exerciseId,
      input.exerciseOwner.environment,
      input.exerciseOwner.organizationId,
      input.exerciseOwner.endUserId,
      'ab'.repeat(32),
    ],
  );
}

describe('writing practice attempt history (real Postgres)', () => {
  it('orders newest-first and breaks equal receipt times by attempt ID', async () => {
    await insertExercise(EXERCISE_ID, owner);
    await insertAttempt({
      attemptId: 'attempt-b',
      exerciseId: EXERCISE_ID,
      exerciseOwner: owner,
      serverReceiptTime: '2026-01-01T00:00:00.000Z',
    });
    await insertAttempt({
      attemptId: 'attempt-c',
      exerciseId: EXERCISE_ID,
      exerciseOwner: owner,
      serverReceiptTime: '2026-01-01T00:00:00.000Z',
    });
    await insertAttempt({
      attemptId: 'attempt-a',
      exerciseId: EXERCISE_ID,
      exerciseOwner: owner,
      serverReceiptTime: '2026-01-02T00:00:00.000Z',
    });

    const page = await attempts.listForExercise(
      owner,
      EXERCISE_ID,
      undefined,
      10,
    );
    expect(page.map((row) => row.attemptId)).toEqual([
      'attempt-a',
      'attempt-c',
      'attempt-b',
    ]);

    // Keyset continuation from the last returned position: the next page
    // holds the rows strictly after it, with the same tie-breaker.
    const next = await attempts.listForExercise(
      owner,
      EXERCISE_ID,
      {
        receiptTime: page[0]!.serverReceiptTime,
        attemptId: page[0]!.attemptId,
      },
      10,
    );
    expect(next.map((row) => row.attemptId)).toEqual([
      'attempt-c',
      'attempt-b',
    ]);
  });

  it('scopes history to one owner and exercise even when IDs are shared', async () => {
    await insertExercise(EXERCISE_ID, owner);
    await insertExercise(OTHER_ORG_EXERCISE_ID, {
      ...owner,
      organizationId: OTHER_ORGANIZATION_ID,
    });
    await insertExercise(PRODUCTION_EXERCISE_ID, {
      ...owner,
      environment: 'production' as const,
    });
    for (const exerciseId of [
      EXERCISE_ID,
      OTHER_ORG_EXERCISE_ID,
      PRODUCTION_EXERCISE_ID,
    ]) {
      await insertAttempt({
        attemptId: `attempt-${exerciseId}`,
        exerciseId,
        exerciseOwner:
          exerciseId === OTHER_ORG_EXERCISE_ID
            ? { ...owner, organizationId: OTHER_ORGANIZATION_ID }
            : exerciseId === PRODUCTION_EXERCISE_ID
              ? { ...owner, environment: 'production' as const }
              : owner,
        serverReceiptTime: '2026-01-01T00:00:00.000Z',
      });
    }

    const sandbox = await attempts.listForExercise(
      owner,
      EXERCISE_ID,
      undefined,
      10,
    );
    expect(sandbox.map((row) => row.attemptId)).toEqual([
      `attempt-${EXERCISE_ID}`,
    ]);
    // Same exercise ID, another owner: the owner predicate, not the foreign
    // key, decides visibility.
    await expect(
      attempts.listForExercise(
        { ...owner, organizationId: OTHER_ORGANIZATION_ID },
        EXERCISE_ID,
        undefined,
        10,
      ),
    ).resolves.toEqual([]);
    await expect(
      attempts.listForExercise(
        { ...owner, endUserId: OTHER_END_USER_ID },
        EXERCISE_ID,
        undefined,
        10,
      ),
    ).resolves.toEqual([]);
    await expect(
      attempts.listForExercise(
        { ...owner, environment: 'production' as const },
        EXERCISE_ID,
        undefined,
        10,
      ),
    ).resolves.toEqual([]);
  });

  it('erases one subject across environments in bounded batches, leaving others intact', async () => {
    const otherSubject = {
      ...owner,
      organizationId: OTHER_ORGANIZATION_ID,
    };
    const productionOwner = { ...owner, environment: 'production' as const };
    await insertExercise(EXERCISE_ID, owner);
    await insertExercise(OTHER_ORG_EXERCISE_ID, otherSubject);
    await insertExercise(PRODUCTION_EXERCISE_ID, productionOwner);
    for (const [index, exerciseOwner] of [
      owner,
      owner,
      otherSubject,
      productionOwner,
    ].entries()) {
      const exerciseId =
        exerciseOwner.organizationId === OTHER_ORGANIZATION_ID
          ? OTHER_ORG_EXERCISE_ID
          : exerciseOwner.environment === 'production'
            ? PRODUCTION_EXERCISE_ID
            : EXERCISE_ID;
      await insertAttempt({
        attemptId: `erase-attempt-${index}`,
        exerciseId,
        exerciseOwner,
        serverReceiptTime: `2026-01-0${index + 1}T00:00:00.000Z`,
      });
      await insertGrade({
        gradeId: `erase-grade-${index}`,
        exerciseId,
        exerciseOwner,
      });
    }
    const subject = {
      organizationId: ORGANIZATION_ID,
      endUserId: END_USER_ID,
    };

    // Limit 1: each call removes one row, so a crash between batches leaves
    // rows the next sweep finds by subject.
    await expect(
      new PostgresWritingPracticeAttemptRepository(client).eraseByEndUser(
        subject,
        1,
      ),
    ).resolves.toBe(1);
    await expect(attempts.eraseByEndUser(subject, 1)).resolves.toBe(1);
    // The same subject's Production row erases too: the step is scoped by
    // (Organization, End-User ID), not by Environment.
    await expect(attempts.eraseByEndUser(subject, 10)).resolves.toBe(1);
    await expect(attempts.eraseByEndUser(subject, 10)).resolves.toBe(0);

    await expect(grades.eraseByEndUser(subject, 1)).resolves.toBe(1);
    await expect(grades.eraseByEndUser(subject, 1)).resolves.toBe(1);
    await expect(grades.eraseByEndUser(subject, 10)).resolves.toBe(1);
    await expect(grades.eraseByEndUser(subject, 10)).resolves.toBe(0);

    const remainingAttempts = await pool.query<{ attempt_id: string }>(
      'SELECT attempt_id FROM writing_practice_attempts ORDER BY attempt_id',
    );
    const remainingGrades = await pool.query<{ grade_id: string }>(
      'SELECT grade_id FROM writing_practice_grades ORDER BY grade_id',
    );
    // Only the other Organization's rows survive; it shares the End-User ID.
    expect(remainingAttempts.rows).toEqual([{ attempt_id: 'erase-attempt-2' }]);
    expect(remainingGrades.rows).toEqual([{ grade_id: 'erase-grade-2' }]);
  });
});
