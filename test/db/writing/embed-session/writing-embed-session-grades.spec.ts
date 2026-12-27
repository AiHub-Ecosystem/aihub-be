import type { Pool } from 'pg';

import {
  EMBED_SESSION_GRADE_LIMIT,
  EMBED_SESSION_GRADE_WINDOW_MS,
} from '@/modules/writing/grading/application/embed-session/writing-embed-grade-reservation.port';
import { PostgresWritingEmbedGradeReservationRepository } from '@/modules/writing/grading/infrastructure/postgres-writing-embed-grade-reservation.repository';
import {
  type EmbedSessionDbEnvironment,
  type EmbedSessionDbHarness,
  createEmbedSessionDbHarness,
} from '../../../support/writing/writing-embed-sessions-db.spec-support';
import { createFixturePrismaClient } from '../../shared/fixture-prisma-client';

const ORG_MAIN = 'org_embed_grades_db';
const ORG_OTHER = 'org_embed_grades_db_other';
const USER_MAIN = 'learner_embed_grades_db';
const EXERCISE_MAIN = '11111111-1111-4111-8111-111111111196';
const EXERCISE_SECOND = '22222222-2222-4222-8222-222222222296';
const LEASE_MS = 120_000;

let harness: EmbedSessionDbHarness;

async function seedShortWritingExercise(
  pool: Pool,
  owner: {
    readonly environment: string;
    readonly organizationId: string;
    readonly endUserId: string;
  },
  exerciseId: string,
): Promise<void> {
  await pool.query(
    `INSERT INTO writing_practice_exercises (
       exercise_id, environment, organization_id, end_user_id,
       session_id, exercise_index, meta, exercise, planned_types
     ) VALUES ($1, $2, $3, $4, NULL, NULL,
       '{"type":"short_writing","instruction":"Rewrite.","number_of_questions":2}'::jsonb,
       '[
         {"questions_no":1,"question_text":"Q1.","question_image":null,"hint":[],"correct":{"sample_answer":"A1.","ai_grading_rubric":"R1.","note":null}},
         {"questions_no":2,"question_text":"Q2.","question_image":null,"hint":[],"correct":{"sample_answer":"A2.","ai_grading_rubric":"R2.","note":null}}
       ]'::jsonb,
       '["short_writing"]'::jsonb)`,
    [exerciseId, owner.environment, owner.organizationId, owner.endUserId],
  );
}

beforeAll(() => {
  harness = createEmbedSessionDbHarness();
});

afterAll(async () => {
  await harness.close();
});

beforeEach(async () => {
  const orgs = [ORG_MAIN, ORG_OTHER];
  for (const pool of [harness.production, harness.sandbox]) {
    await pool.query(
      'DELETE FROM writing_embed_grade_reservations WHERE organization_id = ANY($1)',
      [orgs],
    );
    await pool.query(
      'DELETE FROM writing_practice_exercises WHERE organization_id = ANY($1)',
      [orgs],
    );
  }
});

describe('Writing embed grade reservations (real Production and Sandbox runtime databases)', () => {
  it.each(['production', 'sandbox'] as const)(
    'allows at most 5 concurrent reservations per question in %s and honors exercise/question/owner isolation',
    async (environment: EmbedSessionDbEnvironment) => {
      const owner = {
        environment,
        organizationId: ORG_MAIN,
        endUserId: USER_MAIN,
      };
      const pool = harness.poolFor(environment);
      await seedShortWritingExercise(pool, owner, EXERCISE_MAIN);
      await seedShortWritingExercise(pool, owner, EXERCISE_SECOND);
      const client = createFixturePrismaClient(
        harness.databaseUrlFor(environment),
        undefined,
        undefined,
        20,
      );
      try {
        const repository = new PostgresWritingEmbedGradeReservationRepository(
          client,
        );
        const results = await Promise.all(
          Array.from({ length: 10 }, (_, index) =>
            repository.reserve({
              reservationId: `res-${environment}-${index}`,
              owner,
              exerciseId: EXERCISE_MAIN,
              questionNo: 1,
              limit: EMBED_SESSION_GRADE_LIMIT,
              windowMs: EMBED_SESSION_GRADE_WINDOW_MS,
              leaseMs: LEASE_MS,
            }),
          ),
        );
        const reserved = results.filter((item) => item.kind === 'reserved');
        const limited = results.filter(
          (item) => item.kind === 'limit_exceeded',
        );
        expect(reserved).toHaveLength(5);
        expect(limited).toHaveLength(5);
        for (const item of limited) {
          expect(item.retryAfterMs).toBeGreaterThan(0);
          expect(item.retryAfterMs).toBeLessThanOrEqual(LEASE_MS);
        }

        await expect(
          repository.reserve({
            reservationId: `res-${environment}-q2`,
            owner,
            exerciseId: EXERCISE_MAIN,
            questionNo: 2,
            limit: EMBED_SESSION_GRADE_LIMIT,
            windowMs: EMBED_SESSION_GRADE_WINDOW_MS,
            leaseMs: LEASE_MS,
          }),
        ).resolves.toMatchObject({ kind: 'reserved' });

        await expect(
          repository.reserve({
            reservationId: `res-${environment}-ex2`,
            owner,
            exerciseId: EXERCISE_SECOND,
            questionNo: 1,
            limit: EMBED_SESSION_GRADE_LIMIT,
            windowMs: EMBED_SESSION_GRADE_WINDOW_MS,
            leaseMs: LEASE_MS,
          }),
        ).resolves.toMatchObject({ kind: 'reserved' });

        await expect(
          repository.reserve({
            reservationId: `res-${environment}-other-org`,
            owner: { ...owner, organizationId: ORG_OTHER },
            exerciseId: EXERCISE_MAIN,
            questionNo: 1,
            limit: EMBED_SESSION_GRADE_LIMIT,
            windowMs: EMBED_SESSION_GRADE_WINDOW_MS,
            leaseMs: LEASE_MS,
          }),
        ).resolves.toEqual({ kind: 'not_found' });
      } finally {
        await client.close();
      }
    },
  );

  it('consumes committed slots for 24h, releases uncommitted slots, expires crashed leases, cleans expired rows, and cascades on erasure', async () => {
    const owner = {
      environment: 'sandbox' as const,
      organizationId: ORG_MAIN,
      endUserId: USER_MAIN,
    };
    await seedShortWritingExercise(harness.sandbox, owner, EXERCISE_MAIN);
    const client = createFixturePrismaClient(
      harness.databaseUrlFor('sandbox'),
      undefined,
      undefined,
      10,
    );
    try {
      const repository = new PostgresWritingEmbedGradeReservationRepository(
        client,
      );
      for (let index = 0; index < 5; index += 1) {
        const res = await repository.reserve({
          reservationId: `lifecycle-${index}`,
          owner,
          exerciseId: EXERCISE_MAIN,
          questionNo: 1,
          limit: EMBED_SESSION_GRADE_LIMIT,
          windowMs: EMBED_SESSION_GRADE_WINDOW_MS,
          leaseMs: LEASE_MS,
        });
        expect(res.kind).toBe('reserved');
      }

      // Consume the first four, release the fifth (unbilled failure).
      for (let index = 0; index < 4; index += 1) {
        await repository.consume(client, `lifecycle-${index}`);
      }
      await repository.release('lifecycle-0');
      await repository.release('lifecycle-4');

      const states = await harness.sandbox.query<{
        reservation_id: string;
        state: string;
      }>(
        'SELECT reservation_id, state FROM writing_embed_grade_reservations WHERE exercise_id = $1 ORDER BY reservation_id',
        [EXERCISE_MAIN],
      );
      expect(states.rows).toEqual([
        { reservation_id: 'lifecycle-0', state: 'consumed' },
        { reservation_id: 'lifecycle-1', state: 'consumed' },
        { reservation_id: 'lifecycle-2', state: 'consumed' },
        { reservation_id: 'lifecycle-3', state: 'consumed' },
      ]);

      // Fill slot 5 with a crashed uncommitted reservation whose lease then expires.
      await repository.reserve({
        reservationId: 'lifecycle-crashed',
        owner,
        exerciseId: EXERCISE_MAIN,
        questionNo: 1,
        limit: EMBED_SESSION_GRADE_LIMIT,
        windowMs: EMBED_SESSION_GRADE_WINDOW_MS,
        leaseMs: LEASE_MS,
      });
      await harness.sandbox.query(
        "UPDATE writing_embed_grade_reservations SET reserved_at = now() - interval '3 minutes', expires_at = now() - interval '1 second' WHERE reservation_id = 'lifecycle-crashed'",
      );
      const deleted = await repository.deleteExpired(new Date(), 100);
      expect(deleted).toBe(1);

      await expect(
        repository.reserve({
          reservationId: 'lifecycle-after-crash',
          owner,
          exerciseId: EXERCISE_MAIN,
          questionNo: 1,
          limit: EMBED_SESSION_GRADE_LIMIT,
          windowMs: EMBED_SESSION_GRADE_WINDOW_MS,
          leaseMs: LEASE_MS,
        }),
      ).resolves.toMatchObject({ kind: 'reserved' });

      // Deleting the owning exercise cascades to remove reservations.
      await harness.sandbox.query(
        'DELETE FROM writing_practice_exercises WHERE exercise_id = $1',
        [EXERCISE_MAIN],
      );
      const remaining = await harness.sandbox.query<{ count: number }>(
        'SELECT COUNT(*)::int AS count FROM writing_embed_grade_reservations WHERE exercise_id = $1',
        [EXERCISE_MAIN],
      );
      expect(remaining.rows[0]?.count).toBe(0);
    } finally {
      await client.close();
    }
  });
});
