import type { Pool } from 'pg';

import { PostgresEndUserErasureRepository } from '@/modules/privacy/infrastructure/postgres-end-user-erasure.repository';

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
});
