import type { Pool } from 'pg';

import { IdempotencyService } from '@/modules/idempotency/application/idempotency-service';
import { PostgresIdempotencyRepository } from '@/modules/idempotency/infrastructure/postgres-idempotency.repository';
import type { PrismaClient } from '@/modules/persistence/persistence.module';
import { WritingEmbedSessions } from '@/modules/writing/grading/application/embed-session/writing-embed-sessions';
import { ListWritingPracticeAttempts } from '@/modules/writing/grading/application/list-writing-practice-attempts';
import { WritingPracticeAttemptRecorder } from '@/modules/writing/grading/application/writing-practice-attempt-recorder';
import { WritingPracticeExerciseSnapshots } from '@/modules/writing/grading/application/writing-practice-exercise.service';
import { PostgresWritingEmbedSessionRepository } from '@/modules/writing/grading/infrastructure/postgres-writing-embed-session.repository';
import { PostgresWritingPracticeAttemptRepository } from '@/modules/writing/grading/infrastructure/postgres-writing-practice-attempt.repository';
import { PostgresWritingPracticeExerciseRepository } from '@/modules/writing/grading/infrastructure/postgres-writing-practice-exercise.repository';
import { PostgresWritingPracticeGradeRepository } from '@/modules/writing/grading/infrastructure/postgres-writing-practice-grade.repository';
import {
  createSandboxTestPool,
  createTestPool,
  sandboxTestDatabaseUrl,
  testDatabaseUrl,
} from '../../db/shared/database';
import { createFixturePrismaClient } from '../../db/shared/fixture-prisma-client';

export type EmbedSessionDbEnvironment = 'production' | 'sandbox';

export interface EmbedSessionDbHarness {
  readonly production: Pool;
  readonly sandbox: Pool;
  poolFor(environment: EmbedSessionDbEnvironment): Pool;
  databaseUrlFor(environment: EmbedSessionDbEnvironment): string;
  stack(environment: EmbedSessionDbEnvironment): {
    readonly service: WritingEmbedSessions;
    readonly sessions: PostgresWritingEmbedSessionRepository;
    readonly exercises: PostgresWritingPracticeExerciseRepository;
    readonly attemptRecorder: WritingPracticeAttemptRecorder;
    readonly listAttempts: ListWritingPracticeAttempts;
  };
  close(): Promise<void>;
}

const EMBED_SESSION_POOL_MAX = 30;

export function createEmbedSessionDbHarness(): EmbedSessionDbHarness {
  const production = createTestPool();
  const sandbox = createSandboxTestPool();
  const productionClient = createFixturePrismaClient(
    testDatabaseUrl(),
    undefined,
    undefined,
    EMBED_SESSION_POOL_MAX,
  );
  const sandboxClient = createFixturePrismaClient(
    sandboxTestDatabaseUrl(),
    undefined,
    undefined,
    EMBED_SESSION_POOL_MAX,
  );

  const clientFor = (environment: EmbedSessionDbEnvironment): PrismaClient =>
    environment === 'production' ? productionClient : sandboxClient;

  return {
    production,
    sandbox,
    poolFor: (environment) =>
      environment === 'production' ? production : sandbox,
    databaseUrlFor: (environment) =>
      environment === 'production'
        ? testDatabaseUrl()
        : sandboxTestDatabaseUrl(),
    stack: (environment) => {
      const client = clientFor(environment);
      const exercises = new PostgresWritingPracticeExerciseRepository(client);
      const snapshots = new WritingPracticeExerciseSnapshots(exercises);
      const sessions = new PostgresWritingEmbedSessionRepository(client);
      const attempts = new PostgresWritingPracticeAttemptRepository(client);
      const grades = new PostgresWritingPracticeGradeRepository(client);
      const idempotency = new IdempotencyService(
        new PostgresIdempotencyRepository(client),
      );
      const attemptRecorder = new WritingPracticeAttemptRecorder(
        idempotency,
        snapshots,
        attempts,
        grades,
      );
      const service = new WritingEmbedSessions(
        {
          findConfig: async (organizationId: string) => ({
            embedId: `embed_${environment}_${organizationId}`,
            organizationId,
            environment,
            origins: ['https://parent.example'],
          }),
        } as never,
        snapshots,
        sessions,
        attempts,
        { enabled: true },
        attemptRecorder,
      );
      const listAttempts = new ListWritingPracticeAttempts(snapshots, attempts);
      return { service, sessions, exercises, attemptRecorder, listAttempts };
    },
    close: async () => {
      await Promise.all([productionClient.close(), sandboxClient.close()]);
      await Promise.all([production.end(), sandbox.end()]);
    },
  };
}

export async function seedGapFillingExercise(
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
       '{"type":"gap_filling","number_of_questions":1}'::jsonb,
       '[{"questions_no":1,"question_text":"Complete the sentence.","question_image":null,"correct":["right"]}]'::jsonb,
       '["gap_filling"]'::jsonb)`,
    [exerciseId, owner.environment, owner.organizationId, owner.endUserId],
  );
}

export function rawEmbedToken(url: string): string {
  const token = new URL(url).hash.slice('#token='.length);
  if (token.length !== 43) throw new Error('session URL token is malformed');
  return token;
}
