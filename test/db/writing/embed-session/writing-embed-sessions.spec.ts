import { runIdempotencyCleanupCommand } from '@/cli/sweeps/idempotency-cleanup';
import { hashOpaqueToken } from '@/common/security/opaque-token-issuer';
import { EraseWritingPracticeExercises } from '@/modules/writing/grading/application/lifecycle/erase-writing-practice-exercises';
import {
  type EmbedSessionDbHarness,
  createEmbedSessionDbHarness,
  rawEmbedToken,
  seedGapFillingExercise,
} from '../../../support/writing/writing-embed-sessions-db.spec-support';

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

let harness: EmbedSessionDbHarness;

beforeAll(() => {
  harness = createEmbedSessionDbHarness();
});

afterAll(async () => {
  await harness.close();
});

beforeEach(async () => {
  for (const pool of [harness.production, harness.sandbox]) {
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
      await seedGapFillingExercise(
        harness.poolFor(environment),
        owner,
        exerciseId,
      );
      const { service, sessions } = harness.stack(environment);
      const opened = await service.create({
        owner,
        apiKeyHash: 'a'.repeat(64),
        exerciseId,
      });
      const token = rawEmbedToken(opened.iframe_url);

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
        harness
          .stack(environment === 'sandbox' ? 'production' : 'sandbox')
          .service.find(token),
      ).resolves.toBeUndefined();

      const rows = await harness
        .poolFor(environment)
        .query<{ token_hash: string; api_key_hash: string }>(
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
      expect(rawEmbedToken(repeated.iframe_url)).not.toBe(token);
      expect(
        await sessions.find(
          hashOpaqueToken(rawEmbedToken(repeated.iframe_url)),
        ),
      ).toBeDefined();
    },
  );

  it('returns 404 for another Organization, Environment, End-User, or exercise', async () => {
    await seedGapFillingExercise(
      harness.production,
      OWNERS.production,
      EXERCISES.production,
    );
    const { service } = harness.stack('production');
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
    'deletes expired sessions and cascades learner erasure in %s',
    async (environment) => {
      const owner = OWNERS[environment];
      const exerciseId = EXERCISES[environment];
      const pool = harness.poolFor(environment);
      await seedGapFillingExercise(pool, owner, exerciseId);
      await seedGapFillingExercise(
        pool,
        { environment, ...OTHER_OWNER },
        OTHER_EXERCISE,
      );
      const { service, exercises } = harness.stack(environment);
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
      const activeToken = rawEmbedToken(active.iframe_url);
      const otherToken = rawEmbedToken(other.iframe_url);
      const erasedOwnerExpiredToken = rawEmbedToken(expired.iframe_url);
      await pool.query(
        "UPDATE writing_embed_sessions SET created_at = now() - interval '5 hours', expires_at = now() - interval '1 second' WHERE token_hash = $1",
        [hashOpaqueToken(erasedOwnerExpiredToken)],
      );

      const cleanupLogs: string[] = [];
      await runIdempotencyCleanupCommand({
        databaseUrl: harness.databaseUrlFor(environment),
        now: new Date(),
        batchSize: 1,
        emit: (line) => cleanupLogs.push(line),
      });
      expect(cleanupLogs).toHaveLength(1);
      expect(cleanupLogs[0]).toContain('"writing_embed_sessions_deleted":1');
      await expect(
        service.find(erasedOwnerExpiredToken),
      ).resolves.toBeUndefined();

      await expect(
        new EraseWritingPracticeExercises(exercises).execute(owner, 10),
      ).resolves.toEqual({ erased: 1 });
      await expect(service.find(activeToken)).resolves.toBeUndefined();
      await expect(service.find(otherToken)).resolves.toBeDefined();
    },
  );
});
