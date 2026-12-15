import type { Pool } from 'pg';

import { createTestPool } from '../shared/database';

// Immutable practice grades and attempt verification evidence (#2414,
// ADR-0254 decisions 15 to 18). This lane covers what only PostgreSQL can
// settle: cascade erasure, owner-scoped ordering and CHECK constraints.

const ORGANIZATION_ID = 'org_practice_grades';
const END_USER_ID = 'learner-grades';
const EXERCISE_ID = '33333333-3333-4333-8333-333333333333';
const ANSWER_HASH = 'ab'.repeat(32);
const CREATED_AT = '2026-12-16T00:00:00.000Z';

let pool: Pool;

beforeAll(() => {
  pool = createTestPool();
});

afterAll(async () => {
  await pool.end();
});

beforeEach(async () => {
  await pool.query(
    'DELETE FROM writing_practice_exercises WHERE organization_id = $1',
    [ORGANIZATION_ID],
  );
  await pool.query(
    `INSERT INTO writing_practice_exercises (
       exercise_id, environment, organization_id, end_user_id, session_id,
       exercise_index, meta, exercise, planned_types
     ) VALUES ($1, 'sandbox', $2, $3, $4, 1, '{}', '[]', '[]')`,
    [
      EXERCISE_ID,
      ORGANIZATION_ID,
      END_USER_ID,
      '11111111-1111-4111-8111-111111111111',
    ],
  );
});

async function insertGrade(
  gradeId: string,
  overrides: Record<string, unknown> = {},
): Promise<void> {
  const row = {
    gradeId,
    questionNo: 1,
    answerSha256: ANSWER_HASH,
    outcome: 'succeeded',
    score: 8,
    feedback: 'Clear answer.',
    errorCode: null,
    errorRetryable: null,
    createdAt: CREATED_AT,
    ...overrides,
  };
  await pool.query(
    `INSERT INTO writing_practice_grades (
       grade_id, exercise_id, environment, organization_id, end_user_id,
       question_no, answer_sha256, outcome, score, feedback, error_code,
       error_retryable, created_at
     ) VALUES ($1, $2, 'sandbox', $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
    [
      row.gradeId,
      EXERCISE_ID,
      ORGANIZATION_ID,
      END_USER_ID,
      row.questionNo,
      row.answerSha256,
      row.outcome,
      row.score,
      row.feedback,
      row.errorCode,
      row.errorRetryable,
      row.createdAt,
    ],
  );
}

describe('writing practice grades', () => {
  it('orders eligible grades newest first with the grade ID as the tie-break', async () => {
    await insertGrade('grade-a', { score: 6 });
    await insertGrade('grade-c', {
      createdAt: '2026-12-16T00:00:01.000Z',
      score: 9,
    });
    await insertGrade('grade-b', {
      createdAt: '2026-12-16T00:00:01.000Z',
      score: 8,
    });
    await insertGrade('other-answer', { answerSha256: 'cd'.repeat(32) });

    const rows = await pool.query<{ grade_id: string }>(
      `SELECT grade_id
         FROM writing_practice_grades
        WHERE environment = 'sandbox'
          AND organization_id = $1
          AND end_user_id = $2
          AND exercise_id = $3
          AND question_no = 1
          AND answer_sha256 = $4
          AND created_at <= $5
        ORDER BY created_at DESC, grade_id DESC`,
      [
        ORGANIZATION_ID,
        END_USER_ID,
        EXERCISE_ID,
        ANSWER_HASH,
        '2026-12-16T00:00:01.000Z',
      ],
    );

    expect(rows.rows.map((row) => row.grade_id)).toEqual([
      'grade-c',
      'grade-b',
      'grade-a',
    ]);
  });

  it.each([
    ['a successful grade without a score', { score: null, feedback: 'x' }],
    [
      'a failed grade with a score',
      {
        outcome: 'failed',
        errorCode: 'AI_SERVICE_TIMEOUT',
        errorRetryable: true,
      },
    ],
    [
      'a failed grade without structured evidence',
      { outcome: 'failed', score: null, feedback: null },
    ],
  ])('rejects %s', async (_name, overrides) => {
    await expect(insertGrade('bad-grade', overrides)).rejects.toThrow(
      /check constraint/i,
    );
  });

  it('rejects a non-SHA-256 answer digest and an out-of-range score', async () => {
    await expect(
      insertGrade('bad-hash', { answerSha256: 'not-a-digest' }),
    ).rejects.toThrow(/check constraint/i);
    await expect(insertGrade('bad-score', { score: 11 })).rejects.toThrow(
      /check constraint/i,
    );
  });

  it('keeps aggregate tenths bounded on an attempt', async () => {
    await expect(
      pool.query(
        `INSERT INTO writing_practice_attempts (
           attempt_id, exercise_id, environment, organization_id, end_user_id,
           answers_format, answers, verified_score, aggregate_tenths,
           grade_verification, server_receipt_time, status
         ) VALUES ('attempt-bad', $1, 'sandbox', $2, $3, 'by-question-number',
           '{}', '{}', 101, '{}', $4, 'verified')`,
        [EXERCISE_ID, ORGANIZATION_ID, END_USER_ID, CREATED_AT],
      ),
    ).rejects.toThrow(/check constraint/i);
  });

  it('cascades grade erasure from the retained exercise', async () => {
    await insertGrade('grade-cascade');

    await pool.query(
      'DELETE FROM writing_practice_exercises WHERE exercise_id = $1',
      [EXERCISE_ID],
    );

    const rows = await pool.query(
      'SELECT grade_id FROM writing_practice_grades WHERE grade_id = $1',
      ['grade-cascade'],
    );
    expect(rows.rows).toEqual([]);
  });
});
