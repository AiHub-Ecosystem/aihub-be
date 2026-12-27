import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { AihubEnvironment } from '@/common/request-context/aihub-environment';

import { Pool } from 'pg';

import { PostgresEndUserErasureRepository } from '@/modules/privacy/infrastructure/postgres-end-user-erasure.repository';

import {
  createTestPool,
  testDatabaseUrl,
  testDatabaseUrlAsRole,
} from '../../shared/database';
import { createFixturePrismaClient } from '../../shared/fixture-prisma-client';

/**
 * The Sandbox tier keeps its erasure progress in the Production control plane
 * through its restricted login (#2259, ADR-0231). Only a real role proves what
 * that login can do: superusers and table owners skip row policies.
 */

const SUBJECT = { organizationId: 'org_erasure_login', endUserId: 'learner' };
const MIGRATION = join(
  __dirname,
  '../../../../prisma/migrations/0115_sandbox_erasure_sweep_access/migration.sql',
);

let pool: Pool;
let sandboxLogin: Pool;
let productionRuntime: Pool;
let ownerClient: ReturnType<typeof createFixturePrismaClient>;
let sandboxClient: ReturnType<typeof createFixturePrismaClient>;
let workflows: PostgresEndUserErasureRepository;
let sandboxTier: PostgresEndUserErasureRepository;
let operationId: string;

beforeAll(async () => {
  pool = createTestPool();
  // The lane replays migrations before it creates this role, so run the
  // migration's own grant block now instead of repeating the grants here.
  const migration = await readFile(MIGRATION, 'utf8');
  await pool.query(migration.slice(migration.indexOf('DO $migration$')));
  sandboxLogin = new Pool({
    connectionString: testDatabaseUrlAsRole('aihub_sandbox_reader'),
  });
  productionRuntime = new Pool({
    connectionString: testDatabaseUrlAsRole('aihub_production_runtime'),
  });
  ownerClient = createFixturePrismaClient(testDatabaseUrl());
  sandboxClient = createFixturePrismaClient(
    testDatabaseUrlAsRole('aihub_sandbox_reader'),
  );
  workflows = new PostgresEndUserErasureRepository(ownerClient);
  sandboxTier = new PostgresEndUserErasureRepository(sandboxClient);
});

beforeEach(async () => {
  await pool.query(
    'TRUNCATE end_user_erasure_steps, end_user_erasure_workflows',
  );
  ({ operationId } = await workflows.start({
    ...SUBJECT,
    reason: 'support-reference',
    requestedBy: 'operator_1',
  }));
});

afterAll(async () => {
  await Promise.all([
    ownerClient?.close(),
    sandboxClient?.close(),
    sandboxLogin?.end(),
    productionRuntime?.end(),
    pool?.end(),
  ]);
});

async function stepStatus(environment: AihubEnvironment, step: string) {
  const { rows } = await pool.query<{ status: string }>(
    `SELECT status FROM end_user_erasure_steps
     WHERE operation_id = $1 AND environment = $2 AND step_name = $3`,
    [operationId, environment, step],
  );
  return rows[0]?.status;
}

describe('end-user erasure through the Sandbox control-plane login', () => {
  it('connects as the restricted role', async () => {
    await expect(
      sandboxLogin.query('SELECT current_user AS role'),
    ).resolves.toMatchObject({ rows: [{ role: 'aihub_sandbox_reader' }] });
  });

  it('reads the fence and runs Sandbox steps', async () => {
    await expect(sandboxTier.isFenced(SUBJECT)).resolves.toBe(true);
    await expect(
      sandboxTier.isFenced({ ...SUBJECT, endUserId: 'another-learner' }),
    ).resolves.toBe(false);

    const [drain] = await sandboxTier.claim('sandbox', 'sandbox-worker', 10);
    expect(drain).toMatchObject({
      environment: 'sandbox',
      stepName: 'drain',
      subject: SUBJECT,
    });
    if (drain === undefined) throw new Error('no Sandbox step was claimed');
    await expect(
      sandboxTier.record(drain, { kind: 'completed', evidence: {} }),
    ).resolves.toBe(true);
    await expect(stepStatus('sandbox', 'drain')).resolves.toBe('completed');

    const next = await sandboxTier.claim('sandbox', 'sandbox-worker', 20);
    expect(next.map((claim) => claim.stepName)).toContain(
      'writing_practice_attempts',
    );
  });

  it.each(['production', 'control_plane'] as const)(
    'cannot claim or change %s steps',
    async (environment) => {
      await expect(
        sandboxTier.claim(environment, 'sandbox-worker', 10),
      ).resolves.toEqual([]);
      const changed = await sandboxLogin.query(
        `UPDATE end_user_erasure_steps SET status = 'completed'
         WHERE environment = $1`,
        [environment],
      );
      expect(changed.rowCount).toBe(0);
      const { rows } = await pool.query(
        `SELECT DISTINCT status FROM end_user_erasure_steps
         WHERE environment = $1`,
        [environment],
      );
      expect(rows).toEqual([{ status: 'pending' }]);
    },
  );

  it.each(['completed', 'abandoned'])(
    'cannot lift the fence early by marking the workflow %s',
    async (status) => {
      await sandboxLogin.query(
        `UPDATE end_user_erasure_steps SET status = 'completed'`,
      );
      await expect(
        sandboxLogin.query(
          'UPDATE end_user_erasure_workflows SET status = $1',
          [status],
        ),
      ).rejects.toMatchObject({ code: '42501' });
      await expect(workflows.isFenced(SUBJECT)).resolves.toBe(true);
    },
  );

  it('completes the workflow when its Sandbox step is the last one', async () => {
    await pool.query(
      `UPDATE end_user_erasure_steps SET status = 'completed'
       WHERE NOT (environment = 'sandbox' AND step_name = 'usage_records')`,
    );
    const [last] = await sandboxTier.claim('sandbox', 'sandbox-worker', 10);
    if (last === undefined) throw new Error('no Sandbox step was claimed');
    await expect(
      sandboxTier.record(last, { kind: 'completed', evidence: {} }),
    ).resolves.toBe(true);
    await expect(sandboxTier.isFenced(SUBJECT)).resolves.toBe(false);

    // A finished workflow stays finished for this login.
    const reopened = await sandboxLogin.query(
      `UPDATE end_user_erasure_workflows SET status = 'in_progress'`,
    );
    expect(reopened.rowCount).toBe(0);
  });

  it.each([
    'SELECT reason FROM end_user_erasure_workflows',
    'SELECT requested_by FROM end_user_erasure_workflows',
    'DELETE FROM end_user_erasure_steps',
    'DELETE FROM end_user_erasure_workflows',
    `UPDATE end_user_erasure_steps SET environment = 'sandbox'`,
    `UPDATE end_user_erasure_workflows SET end_user_id = 'x'`,
    `INSERT INTO end_user_erasure_steps (operation_id, environment, step_name)
     VALUES ('eue_x', 'sandbox', 'drain')`,
  ])('has no privilege for: %s', async (statement) => {
    await expect(sandboxLogin.query(statement)).rejects.toMatchObject({
      code: '42501',
    });
  });

  it('leaves the Production runtime role unrestricted', async () => {
    const steps = await productionRuntime.query(
      `UPDATE end_user_erasure_steps SET status = 'held'`,
    );
    expect(steps.rowCount).toBeGreaterThan(20);
    const workflow = await productionRuntime.query(
      `UPDATE end_user_erasure_workflows SET status = 'abandoned'`,
    );
    expect(workflow.rowCount).toBe(1);
  });
});
