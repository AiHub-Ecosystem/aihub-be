import { PostgresUsageActorAnonymizationRepository } from '@/modules/metering/usage-recording/infrastructure/postgres/postgres-usage-actor-anonymization.repository';
import { endUserErasureStepExecutors } from '@/modules/privacy/application/end-user-erasure-step-executors';
import { PostgresEndUserErasureRepository } from '@/modules/privacy/infrastructure/postgres-end-user-erasure.repository';
import { PostgresSpeakingGradingJobRepository } from '@/modules/speaking/grading-jobs/infrastructure/postgres/postgres-speaking-grading-job.repository';
import type { Pool } from 'pg';
import { erasureStepFixture } from '../../support/privacy/end-user-erasure-step-fixture';

import { createTestPool, testDatabaseUrl } from '../shared/database';
import { createFixturePrismaClient } from '../shared/fixture-prisma-client';

// #2259 B-1: the claim scan must agree with the domain step graph per
// environment and must not let a dead holder keep a workflow in the scan.

const ORG = 'org_claim_scan';

let pool: Pool;
let client: ReturnType<typeof createFixturePrismaClient>;
let store: PostgresEndUserErasureRepository;

async function start(endUserId: string) {
  return store.start({
    organizationId: ORG,
    endUserId,
    reason: 'claim-scan',
    requestedBy: 'operator',
  });
}

beforeAll(async () => {
  pool = createTestPool();
  client = createFixturePrismaClient(testDatabaseUrl());
  store = new PostgresEndUserErasureRepository(client);
  await pool.query(
    `INSERT INTO organizations (id, name, status) VALUES ($1, $1, 'active')
     ON CONFLICT DO NOTHING`,
    [ORG],
  );
});

beforeEach(async () => {
  await pool.query(
    'TRUNCATE end_user_erasure_steps, end_user_erasure_workflows',
  );
});

afterAll(async () => {
  await client?.close();
  await pool?.end();
});

afterEach(async () => {
  await pool.query(
    'DELETE FROM speaking_grading_jobs WHERE organization_id = $1',
    [ORG],
  );
  await pool.query('DELETE FROM api_keys WHERE organization_id = $1', [ORG]);
});

describe('end-user erasure claim scan', () => {
  it('does not let a Sandbox drain satisfy a Production prerequisite', async () => {
    const { operationId } = await start('sandbox-drain-only');
    await pool.query(
      `UPDATE end_user_erasure_steps SET status = 'completed'
       WHERE operation_id = $1 AND environment = 'sandbox'
         AND step_name = 'drain'`,
      [operationId],
    );

    const claims = await store.claim('production', 'worker_1', 10);
    expect(claims.map((claim) => claim.stepName)).toEqual(['drain']);
  });

  it('skips a workflow whose pending steps wait on a dead holder', async () => {
    const older: string[] = [];
    for (let index = 0; index < 20; index += 1) {
      const { operationId } = await start(`waiting-${index}`);
      older.push(operationId);
    }
    // Drain completes so the Speaking steps become pending, but their holder
    // needs a human, so they can never be claimed.
    await pool.query(
      `UPDATE end_user_erasure_steps SET status = 'completed'
       WHERE operation_id = ANY($1) AND environment = 'production'
         AND step_name NOT IN ('speaking_grading_jobs', 'speaking_result_ownership')`,
      [older],
    );
    await pool.query(
      `UPDATE end_user_erasure_steps SET status = 'action_required'
       WHERE operation_id = ANY($1) AND environment = 'control_plane'
         AND step_name = 'speaking_provider'`,
      [older],
    );
    const last = await start('new-workflow');

    const claims = await store.claim('production', 'worker_1', 20);
    expect(claims.map((claim) => claim.operationId)).toContain(
      last.operationId,
    );
  });

  it('holds usage while a running Speaking job exists', async () => {
    const endUserId = 'late-worker';
    await start(endUserId);
    await pool.query(
      `INSERT INTO api_keys (id, organization_id, key_hash, key_prefix, name)
       VALUES ($1, $2, sha256(convert_to($1, 'UTF8')), 'aihub_prod_x', $1)
       ON CONFLICT DO NOTHING`,
      [`ak_${ORG}`, ORG],
    );
    await pool.query(
      `INSERT INTO speaking_grading_jobs
         (job_id, organization_id, end_user_id, environment, identity_mode,
          api_key_id, max_concurrent, quota_tracked, quota_unverified,
          audio_asset_id, part, question_id, created_at)
       VALUES ('sgj_01M9ZK0A1B2C3D4E5F6G7H8J9K', $1, $2, 'production',
         'declared_id', $3, 2, false, false, 'aud_live', 1, 'question-1', now())`,
      [ORG, endUserId, `ak_${ORG}`],
    );
    const usage = new PostgresUsageActorAnonymizationRepository(client);
    const speakingJobs = new PostgresSpeakingGradingJobRepository(
      client,
      async () => undefined,
      { read: async () => 0 },
    );
    const executors = endUserErasureStepExecutors(
      erasureStepFixture({
        usageRecords: {
          eraseBatch: async (subject, limit) => ({
            erased: await usage.anonymizeActorBatch(subject, limit),
            pending: 0,
          }),
        },
        speakingGradingJobs: {
          eraseBatch: async (subject, limit) => ({
            erased: await speakingJobs.eraseByEndUser(subject, limit),
            pending: 0,
          }),
        },
        liveSpeakingJobs: speakingJobs.countLiveByEndUser.bind(speakingJobs),
        databaseNow: async () => new Date(),
      }),
    );

    // Complete every earlier Production step so usage_records is the claim.
    await pool.query(
      `UPDATE end_user_erasure_steps SET status = 'completed'
       WHERE environment = 'production'
         AND step_name NOT IN ('speaking_grading_jobs', 'speaking_result_ownership',
           'usage_records')`,
    );

    const [claim] = await store.claim('production', 'worker', 20);
    if (claim === undefined) throw new Error('expected the usage claim');
    expect(claim.stepName).toBe('usage_records');
    const outcome = await executors[claim.stepName]?.(claim);
    expect(outcome).toMatchObject({ kind: 'held' });
    const live = await pool.query<{ count: string }>(
      `SELECT count(*) AS count FROM speaking_grading_jobs WHERE end_user_id = $1`,
      [endUserId],
    );
    expect(live.rows[0]?.count).toBe('1');
  });

  it('holds practice assignments until the Writing provider completes', async () => {
    const endUserId = 'assignment-subject';
    await start(endUserId);
    await pool.query(
      `UPDATE end_user_erasure_steps SET status = 'completed'
       WHERE environment = 'sandbox' AND step_name = 'drain'`,
    );
    // The executor-level hold: the step is not runnable before its holder.
    const erased: string[] = [];
    const executors = endUserErasureStepExecutors(
      erasureStepFixture({
        practiceUpstreams: async () => ({
          upstreams: [],
          truncated: false,
        }),
        writingPracticeAssignments: {
          eraseBatch: async () => {
            erased.push('assignment');
            return { erased: 0, pending: 0 };
          },
        },
      }),
    );
    const claims = await store.claim('sandbox', 'worker', 20);
    expect(claims.map((claim) => claim.stepName)).not.toContain(
      'writing_practice_assignments',
    );
    for (const claim of claims) await executors[claim.stepName]?.(claim);
    expect(erased).toEqual([]);
  });
});
