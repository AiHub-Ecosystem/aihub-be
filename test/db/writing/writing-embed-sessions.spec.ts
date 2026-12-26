import type { Pool } from 'pg';

import { operatorErasureSteps } from '@/cli/clients/operator/operator-end-user-erasure-steps';
import { runIdempotencyCleanupCommand } from '@/cli/sweeps/idempotency-cleanup';
import { hashOpaqueToken } from '@/common/security/opaque-token-issuer';
import { WritingEmbedSessions } from '@/modules/writing/grading/application/embed-session/writing-embed-sessions';
import type { WritingPracticeExerciseOwner } from '@/modules/writing/grading/domain/writing-practice-exercise';
import { PostgresWritingEmbedSessionRepository } from '@/modules/writing/grading/infrastructure/postgres-writing-embed-session.repository';
import { PostgresWritingPracticeAttemptRepository } from '@/modules/writing/grading/infrastructure/postgres-writing-practice-attempt.repository';
import { PostgresWritingPracticeExerciseRepository } from '@/modules/writing/grading/infrastructure/postgres-writing-practice-exercise.repository';
import type { PrismaClient } from '@prisma-client/client';
import {
  createSandboxTestPool,
  createTestPool,
  sandboxTestDatabaseUrl,
  testDatabaseUrl,
} from '../shared/database';
import { createFixturePrismaClient } from '../shared/fixture-prisma-client';

const OWNERS = {
  production: {
    environment: 'production',
    organizationId: 'org_embed_session_db',
    endUserId: 'learner_embed_session_db',
  },
  sandbox: {
    environment: 'sandbox',
    organizationId: 'org_embed_session_db',
    endUserId: 'learner_embed_session_db',
  },
} as const;
const EXERCISES = {
  production: '11111111-1111-4111-8111-111111111111',
  sandbox: '22222222-2222-4222-8222-222222222222',
} as const;
const OTHER_EXERCISE = '33333333-3333-4333-8333-333333333333';
const OTHER_OWNER = {
  organizationId: 'org_embed_session_db_other',
  endUserId: 'learner_embed_session_db_other',
};

let production: Pool;
let sandbox: Pool;
let productionClient: PrismaClient & { close(): Promise<void> };
let sandboxClient: PrismaClient & { close(): Promise<void> };

function clientFor(environment: 'production' | 'sandbox'): PrismaClient {
  return environment === 'production' ? productionClient : sandboxClient;
}

function poolFor(environment: 'production' | 'sandbox'): Pool {
  return environment === 'production' ? production : sandbox;
}

function databaseUrlFor(environment: 'production' | 'sandbox'): string {
  return environment === 'production'
    ? testDatabaseUrl()
    : sandboxTestDatabaseUrl();
}

function makeSessions(environment: 'production' | 'sandbox') {
  const client = clientFor(environment);
  const exercises = new PostgresWritingPracticeExerciseRepository(client);
  const sessions = new PostgresWritingEmbedSessionRepository(client);
  const attempts = new PostgresWritingPracticeAttemptRepository(client);
  const embedConfig = {
    embedId: `embed_${environment}_session_db`,
    organizationId: OWNERS[environment].organizationId,
    environment,
    origins: ['https://parent.example'],
  } as const;
  const service = new WritingEmbedSessions(
    {
      findConfig: async () => embedConfig,
    } as never,
    {
      get: async (owner: WritingPracticeExerciseOwner, exerciseId: string) =>
        await exercises.findByIdForOwner(owner, exerciseId),
    } as never,
    sessions,
    attempts,
    { enabled: true },
  );
  return { service, sessions, client };
}

async function seedExercise(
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

function rawToken(url: string): string {
  const token = new URL(url).hash.slice('#token='.length);
  if (token.length !== 43) throw new Error('session URL token is malformed');
  return token;
}

beforeAll(async () => {
  production = createTestPool();
  sandbox = createSandboxTestPool();
  productionClient = createFixturePrismaClient(testDatabaseUrl());
  sandboxClient = createFixturePrismaClient(sandboxTestDatabaseUrl());
});

afterAll(async () => {
  await Promise.all([productionClient.close(), sandboxClient.close()]);
  await Promise.all([production.end(), sandbox.end()]);
});

beforeEach(async () => {
  for (const pool of [production, sandbox]) {
    await pool.query(
      'DELETE FROM writing_embed_sessions WHERE organization_id = ANY($1)',
      [[OWNERS.production.organizationId, OTHER_OWNER.organizationId]],
    );
    await pool.query(
      'DELETE FROM writing_practice_exercises WHERE organization_id = ANY($1)',
      [[OWNERS.production.organizationId, OTHER_OWNER.organizationId]],
    );
  }
});

describe('Writing embed sessions (real Production and Sandbox runtime databases)', () => {
  it.each(['production', 'sandbox'] as const)(
    'creates and reads sessions only in the %s runtime database',
    async (environment) => {
      const owner = OWNERS[environment];
      const exerciseId = EXERCISES[environment];
      await seedExercise(poolFor(environment), owner, exerciseId);
      const { service, sessions } = makeSessions(environment);
      const opened = await service.create({
        owner,
        apiKeyHash: 'a'.repeat(64),
        exerciseId,
      });
      const token = rawToken(opened.iframe_url);

      expect(new URL(opened.iframe_url).hostname).toBe(
        environment === 'sandbox'
          ? 'sandbox.aihubproduction.com'
          : 'api.aihubproduction.com',
      );
      await expect(service.find(token)).resolves.toMatchObject({
        environment,
        organizationId: owner.organizationId,
        endUserId: owner.endUserId,
        exerciseId,
        tokenHash: hashOpaqueToken(token),
      });
      await expect(
        makeSessions(
          environment === 'sandbox' ? 'production' : 'sandbox',
        ).service.find(token),
      ).resolves.toBeUndefined();

      const rows = await poolFor(environment).query<{
        token_hash: string;
        api_key_hash: string;
      }>(
        'SELECT token_hash, api_key_hash FROM writing_embed_sessions WHERE exercise_id = $1',
        [exerciseId],
      );
      expect(rows.rows).toEqual([
        { token_hash: hashOpaqueToken(token), api_key_hash: 'a'.repeat(64) },
      ]);

      const repeated = await service.create({
        owner,
        apiKeyHash: 'a'.repeat(64),
        exerciseId,
      });
      expect(repeated.exercise_id).toBe(opened.exercise_id);
      expect(rawToken(repeated.iframe_url)).not.toBe(token);
      expect(
        await sessions.find(hashOpaqueToken(rawToken(repeated.iframe_url))),
      ).toBeDefined();
    },
  );

  it('returns 404 for another Organization, Environment, End-User, or exercise', async () => {
    await seedExercise(production, OWNERS.production, EXERCISES.production);
    const { service } = makeSessions('production');
    const hidden = [
      {
        owner: {
          ...OWNERS.production,
          organizationId: OTHER_OWNER.organizationId,
        },
        exerciseId: EXERCISES.production,
      },
      {
        owner: { ...OWNERS.production, environment: 'sandbox' },
        exerciseId: EXERCISES.production,
      },
      {
        owner: { ...OWNERS.production, endUserId: OTHER_OWNER.endUserId },
        exerciseId: EXERCISES.production,
      },
      { owner: OWNERS.production, exerciseId: OTHER_EXERCISE },
    ];

    for (const input of hidden) {
      await expect(
        service.create({
          owner: input.owner,
          apiKeyHash: 'a'.repeat(64),
          exerciseId: input.exerciseId,
        }),
      ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    }
  });

  it.each(['production', 'sandbox'] as const)(
    'deletes expired sessions and runs explicit learner erasure in %s',
    async (environment) => {
      const owner = OWNERS[environment];
      const exerciseId = EXERCISES[environment];
      await seedExercise(poolFor(environment), owner, exerciseId);
      await seedExercise(
        poolFor(environment),
        {
          environment,
          ...OTHER_OWNER,
        },
        OTHER_EXERCISE,
      );
      const { service, sessions, client } = makeSessions(environment);
      const active = await service.create({
        owner,
        apiKeyHash: 'a'.repeat(64),
        exerciseId,
      });
      const expired = await service.create({
        owner,
        apiKeyHash: 'c'.repeat(64),
        exerciseId,
      });
      const other = await service.create({
        owner: { environment, ...OTHER_OWNER },
        apiKeyHash: 'b'.repeat(64),
        exerciseId: OTHER_EXERCISE,
      });
      const activeToken = rawToken(active.iframe_url);
      const otherToken = rawToken(other.iframe_url);
      const erasedOwnerExpiredToken = rawToken(expired.iframe_url);
      await poolFor(environment).query(
        "UPDATE writing_embed_sessions SET expires_at = now() - interval '1 second' WHERE token_hash = $1",
        [hashOpaqueToken(erasedOwnerExpiredToken)],
      );

      const cleanupLogs: string[] = [];
      await runIdempotencyCleanupCommand({
        databaseUrl: databaseUrlFor(environment),
        now: new Date(),
        batchSize: 1,
        emit: (line) => cleanupLogs.push(line),
      });
      expect(cleanupLogs).toHaveLength(1);
      expect(cleanupLogs[0]).toContain('"deleted":0');
      expect(cleanupLogs[0]).toContain('"writing_embed_sessions_deleted":1');
      await expect(
        service.find(erasedOwnerExpiredToken),
      ).resolves.toBeUndefined();

      const composed = operatorErasureSteps({
        runtime: client,
        chartStorage: () => ({}) as never,
        audioClient: {} as never,
        audioStorage: () => ({ deleteObject: async () => undefined }),
        releaseSandboxDispatchReservations: async () => undefined,
        databaseNow: async () => new Date(),
      });
      try {
        await expect(
          composed.steps.writingEmbedSessions.eraseBatch(owner, 10),
        ).resolves.toEqual({ erased: 1, pending: 0 });
      } finally {
        await composed.close();
      }
      await expect(service.find(activeToken)).resolves.toBeUndefined();
      await expect(service.find(otherToken)).resolves.toBeDefined();
      await expect(sessions.countByEndUser(OTHER_OWNER)).resolves.toBe(1);
    },
  );
});
