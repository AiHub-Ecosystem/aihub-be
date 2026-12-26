import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from 'pg';
import { ulid } from 'ulid';

import { runSecurityJournalReapplyCommand } from '@/cli/commands/restore/security-journal-reapply';
import { END_USER_ERASURE_STEPS } from '@/modules/privacy/domain/end-user-erasure-steps';
import { PostgresEndUserErasureRepository } from '@/modules/privacy/infrastructure/postgres-end-user-erasure.repository';
import {
  adminDatabaseUrl,
  createTestPool,
  testDatabaseUrlAsRole,
} from '../../shared/database';
import { createFixturePrismaClient } from '../../shared/fixture-prisma-client';
import {
  dropTenantIsolationTestRoles,
  prepareTenantIsolationTestRoles,
} from '../../shared/tenant-isolation-test-roles';

const RESTORE_POINT = '2026-12-20T09:00:00.000Z';
const pool = createTestPool();
const runtime = createFixturePrismaClient(
  testDatabaseUrlAsRole('aihub_production_runtime'),
);
let organizationId = '';
let actorId = '';
let actorUsername = '';

function entry(
  act:
    | 'customer_end_user.erasure_started'
    | 'customer_end_user.erasure_abandoned',
  endUserId: string,
  operationId: string,
  microsecond: string,
): string {
  return JSON.stringify({
    database: 'aihub',
    id: `sj_${ulid()}`,
    act,
    organization_id: organizationId,
    user_account_id: null,
    recorded_at: `2026-12-20T09:00:00.${microsecond}Z`,
    state: { endUserId, operationId },
  });
}

async function run(payload: string, apply: boolean, output: string[]) {
  const directory = mkdtempSync(join(tmpdir(), 'journal-end-user-'));
  const fence = join(directory, 'fence');
  writeFileSync(
    fence,
    `restore_point=${RESTORE_POINT}\nfence_time=2026-12-20T09:10:00.000Z\n`,
  );
  try {
    return await runSecurityJournalReapplyCommand({
      databaseUrl: testDatabaseUrlAsRole('aihub_production_runtime'),
      database: 'aihub',
      actor: actorUsername,
      since: RESTORE_POINT,
      apply,
      allowEmpty: false,
      payload,
      client: runtime,
      env: { AIHUB_RESTORE_FENCE_MARKER: fence },
      emit: (line) => output.push(line),
    });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

beforeAll(async () => {
  const admin = new Client({ connectionString: adminDatabaseUrl() });
  await admin.connect();
  try {
    await prepareTenantIsolationTestRoles(admin);
  } finally {
    await admin.end();
  }
  // Match ops/postgres/provision-roles.sql after its broad fixture grant.
  await pool.query(
    'GRANT EXECUTE ON FUNCTION public.redact_account_audit_events(text[], text) TO aihub_production_runtime',
  );
  await pool.query(
    'REVOKE UPDATE, DELETE, TRUNCATE ON public.organization_audit_events FROM aihub_production_runtime',
  );
  await pool.query(
    'REVOKE SELECT, UPDATE, DELETE, TRUNCATE ON public.security_journal FROM aihub_production_runtime',
  );
});

beforeEach(async () => {
  organizationId = `org_${ulid().toLowerCase()}`;
  actorId = `usr_${ulid()}`;
  actorUsername = `journal_${ulid().slice(0, 10).toLowerCase()}`;
  await pool.query(
    'TRUNCATE end_user_erasure_steps, end_user_erasure_workflows',
  );
  await pool.query('DELETE FROM security_journal');
  await pool.query(
    `INSERT INTO organizations (id, name, status, entitlements, rate_limit_rpm,
       max_concurrent, monthly_request_quota, hard_stop_on_quota, created_at, updated_at)
     VALUES ($1, $2, 'active', ARRAY[]::text[], 60, 5, 100, false, now(), now())`,
    [organizationId, `Journal ${organizationId}`],
  );
  await pool.query(
    `INSERT INTO user_accounts (id, username, status, created_at, updated_at)
     VALUES ($1, $2, 'active', now(), now())`,
    [actorId, actorUsername],
  );
});

afterAll(async () => {
  await runtime.close();
  await pool.end();
  const admin = new Client({ connectionString: adminDatabaseUrl() });
  await admin.connect();
  try {
    await dropTenantIsolationTestRoles(admin);
  } finally {
    await admin.end();
  }
});

it('recreates a fenced workflow, leaves preview untouched, and marks the second run held', async () => {
  await pool.query('UPDATE organizations SET status = $2 WHERE id = $1', [
    organizationId,
    'suspended',
  ]);
  const endUserId = `customer-${ulid().toLowerCase()}`;
  const operationId = `eue_${ulid()}`;
  const payload = entry(
    'customer_end_user.erasure_started',
    endUserId,
    operationId,
    '000001',
  );
  const before = await pool.query('SELECT * FROM end_user_erasure_workflows');
  const preview: string[] = [];
  await run(payload, false, preview);
  expect(preview.at(-1)).toContain('"would_apply":1');
  expect(preview.join('\n')).not.toContain(endUserId);
  await expect(
    pool.query('SELECT * FROM end_user_erasure_workflows'),
  ).resolves.toEqual(before);
  await expect(
    pool.query('SELECT count(*)::text AS count FROM security_journal'),
  ).resolves.toMatchObject({ rows: [{ count: '0' }] });

  const applied: string[] = [];
  await run(payload, true, applied);
  expect(applied.join('\n')).not.toContain(endUserId);
  const workflow = await pool.query<{
    operation_id: string;
    status: string;
    requested_by: string;
    reason: string;
  }>(
    'SELECT operation_id, status, requested_by, reason FROM end_user_erasure_workflows WHERE operation_id = $1',
    [operationId],
  );
  const workflowRows = workflow.rows;
  expect(workflowRows).toHaveLength(1);
  expect(workflowRows[0]).toMatchObject({
    operation_id: operationId,
    status: 'in_progress',
    requested_by: actorUsername,
  });
  expect(workflowRows[0]?.reason).toContain(
    'Recreated from security journal entry',
  );
  const steps = await pool.query<{ count: string }>(
    'SELECT count(*)::text AS count FROM end_user_erasure_steps WHERE operation_id = $1',
    [operationId],
  );
  expect(Number(steps.rows[0]?.count)).toBe(END_USER_ERASURE_STEPS.length);
  const pending = await pool.query<{ count: string }>(
    `SELECT count(*)::text AS count FROM end_user_erasure_steps
     WHERE operation_id = $1 AND status = 'pending'`,
    [operationId],
  );
  expect(Number(pending.rows[0]?.count)).toBe(END_USER_ERASURE_STEPS.length);
  const store = new PostgresEndUserErasureRepository(runtime);
  await expect(store.isFenced({ organizationId, endUserId })).resolves.toBe(
    true,
  );
  await expect(
    store.claim('production', 'journal-test', 100),
  ).resolves.toContainEqual(expect.objectContaining({ operationId }));
  const marker = await pool.query<{ id: string; shipped_at: Date | null }>(
    'SELECT id, shipped_at FROM security_journal WHERE id = $1',
    [(JSON.parse(payload) as { id: string }).id],
  );
  expect(marker.rows).toHaveLength(1);
  expect(marker.rows[0]?.shipped_at).not.toBeNull();

  const again: string[] = [];
  await run(payload, true, again);
  expect(again.join('\n')).not.toContain(endUserId);
  expect(again.at(-1)).toContain('"held":1');
});

it('hides an abandon when a later start fences the same subject, even if the first start is held', async () => {
  const endUserId = `customer-${ulid().toLowerCase()}`;
  const operationId = `eue_${ulid()}`;
  await pool.query(
    `INSERT INTO end_user_erasure_workflows (operation_id, organization_id, end_user_id, reason, requested_by)
     VALUES ($1, $2, $3, 'restored active workflow', $4)`,
    [operationId, organizationId, endUserId, actorUsername],
  );
  const abandon = entry(
    'customer_end_user.erasure_abandoned',
    endUserId,
    operationId,
    '000002',
  );
  const laterStart = entry(
    'customer_end_user.erasure_started',
    endUserId,
    `eue_${ulid()}`,
    '000003',
  );
  const output: string[] = [];
  await run(`${abandon}\n${laterStart}`, true, output);
  const withdrawn = output.find((line) =>
    line.includes('security_journal_withdrawn_after_restore_point'),
  );
  expect(withdrawn).toContain('"entries":[]');
  expect(output.join('\n')).not.toContain(endUserId);
  const workflowForSubject = await pool.query<{
    operation_id: string;
    status: string;
  }>(
    'SELECT operation_id, status FROM end_user_erasure_workflows WHERE organization_id = $1 AND end_user_id = $2',
    [organizationId, endUserId],
  );
  expect(workflowForSubject.rows).toContainEqual(
    expect.objectContaining({
      operation_id: operationId,
      status: 'in_progress',
    }),
  );
  expect(workflowForSubject.rows).toHaveLength(1);
});

it('lists an abandon command when there is no later start for the subject', async () => {
  const endUserId = `customer-${ulid().toLowerCase()}`;
  const operationId = `eue_${ulid()}`;
  await pool.query(
    `INSERT INTO end_user_erasure_workflows (operation_id, organization_id, end_user_id, reason, requested_by)
     VALUES ($1, $2, $3, 'restored active workflow', $4)`,
    [operationId, organizationId, endUserId, actorUsername],
  );
  const output: string[] = [];
  await run(
    entry(
      'customer_end_user.erasure_abandoned',
      endUserId,
      operationId,
      '000001',
    ),
    false,
    output,
  );
  const withdrawn = output.find((line) =>
    line.includes('security_journal_withdrawn_after_restore_point'),
  );
  expect(withdrawn).toContain(operationId);
  expect(withdrawn).not.toContain(endUserId);
});

it('counts all journal rows and keeps the recreated workflow unchanged on a held rerun', async () => {
  const endUserId = `customer-${ulid().toLowerCase()}`;
  const operationId = `eue_${ulid()}`;
  const payload = entry(
    'customer_end_user.erasure_started',
    endUserId,
    operationId,
    '000001',
  );
  await run(payload, true, []);
  const before = await pool.query(
    'SELECT * FROM end_user_erasure_workflows WHERE organization_id = $1 ORDER BY operation_id',
    [organizationId],
  );
  const stepsBefore = await pool.query(
    'SELECT * FROM end_user_erasure_steps WHERE operation_id = $1 ORDER BY step_name',
    [operationId],
  );
  const journalBefore = await pool.query(
    'SELECT id, act, organization_id, user_account_id, shipped_at FROM security_journal WHERE organization_id = $1 ORDER BY id',
    [organizationId],
  );
  expect(journalBefore.rows).toHaveLength(1);
  await run(payload, true, []);
  await expect(
    pool.query(
      'SELECT * FROM end_user_erasure_workflows WHERE organization_id = $1 ORDER BY operation_id',
      [organizationId],
    ),
  ).resolves.toEqual(before);
  await expect(
    pool.query(
      'SELECT * FROM end_user_erasure_steps WHERE operation_id = $1 ORDER BY step_name',
      [operationId],
    ),
  ).resolves.toEqual(stepsBefore);
  await expect(
    pool.query(
      'SELECT id, act, organization_id, user_account_id, shipped_at FROM security_journal WHERE organization_id = $1 ORDER BY id',
      [organizationId],
    ),
  ).resolves.toEqual(journalBefore);
});

it('leaves the same end-user id unfenced in another Organization and another subject unfenced here', async () => {
  const endUserId = `customer-${ulid().toLowerCase()}`;
  const otherEndUserId = `customer-${ulid().toLowerCase()}`;
  const otherOrganizationId = `org_${ulid().toLowerCase()}`;
  await pool.query(
    `INSERT INTO organizations (id, name, status, entitlements, rate_limit_rpm, max_concurrent, monthly_request_quota, hard_stop_on_quota, created_at, updated_at) VALUES ($1, 'Other', 'active', ARRAY[]::text[], 60, 5, 100, false, now(), now())`,
    [otherOrganizationId],
  );
  const output: string[] = [];
  await run(
    entry(
      'customer_end_user.erasure_started',
      endUserId,
      `eue_${ulid()}`,
      '000001',
    ),
    true,
    output,
  );
  expect(output.join('\n')).not.toContain(endUserId);
  expect(output.join('\n')).not.toContain(otherEndUserId);
  const store = new PostgresEndUserErasureRepository(runtime);
  await expect(
    store.isFenced({ organizationId: otherOrganizationId, endUserId }),
  ).resolves.toBe(false);
  await expect(
    store.isFenced({ organizationId, endUserId: otherEndUserId }),
  ).resolves.toBe(false);
});

it('does not treat a foreign subject operation id as an existing replay', async () => {
  const endUserId = `customer-${ulid().toLowerCase()}`;
  const foreignEndUserId = `customer-${ulid().toLowerCase()}`;
  const operationId = `eue_${ulid()}`;
  await pool.query(
    `INSERT INTO end_user_erasure_workflows (operation_id, organization_id, end_user_id, reason, requested_by)
     VALUES ($1, $2, $3, 'foreign subject', $4)`,
    [operationId, organizationId, foreignEndUserId, actorUsername],
  );
  const payload = entry(
    'customer_end_user.erasure_started',
    endUserId,
    operationId,
    '000001',
  );
  const record = JSON.parse(payload) as { id: string };
  const output: string[] = [];
  await expect(run(payload, true, output)).rejects.toThrow('1 unresolved');
  expect(output.join('\n')).toContain('"outcome":"unresolved"');
  await expect(
    pool.query('SELECT id FROM security_journal WHERE id = $1', [record.id]),
  ).resolves.toMatchObject({ rows: [] });
  await expect(
    pool.query(
      'SELECT operation_id FROM end_user_erasure_workflows WHERE operation_id = $1',
      [operationId],
    ),
  ).resolves.toMatchObject({ rows: [{ operation_id: operationId }] });
  expect(output.join('\n')).not.toContain(endUserId);
});

it('does not create a workflow for a started operation followed by its abandon', async () => {
  const endUserId = `customer-${ulid().toLowerCase()}`;
  const operationId = `eue_${ulid()}`;
  const output: string[] = [];
  await run(
    `${entry('customer_end_user.erasure_started', endUserId, operationId, '000001')}\n${entry('customer_end_user.erasure_abandoned', endUserId, operationId, '000002')}`,
    true,
    output,
  );
  await expect(
    pool.query(
      'SELECT operation_id FROM end_user_erasure_workflows WHERE organization_id = $1 AND end_user_id = $2',
      [organizationId, endUserId],
    ),
  ).resolves.toMatchObject({ rows: [] });
});

it('settles an absent Organization with an absent result and a marker', async () => {
  const missingOrganizationId = `org_${ulid().toLowerCase()}`;
  const originalOrganizationId = organizationId;
  organizationId = missingOrganizationId;
  const payload = entry(
    'customer_end_user.erasure_started',
    `customer-${ulid().toLowerCase()}`,
    `eue_${ulid()}`,
    '000001',
  );
  organizationId = originalOrganizationId;
  const record = JSON.parse(payload) as { id: string };
  const output: string[] = [];
  await run(payload, true, output);
  expect(output.at(-1)).toContain('"absent":1');
  await expect(
    pool.query('SELECT id FROM security_journal WHERE id = $1', [record.id]),
  ).resolves.toMatchObject({ rows: [{ id: record.id }] });
});

it('settles an already fenced subject but creates a new operation after an earlier one completed', async () => {
  const store = new PostgresEndUserErasureRepository(runtime);
  const endUserId = `customer-${ulid().toLowerCase()}`;
  const prior = await store.start({
    organizationId,
    endUserId,
    requestedBy: actorUsername,
    reason: 'existing workflow',
  });
  const alreadyFenced: string[] = [];
  await run(
    entry(
      'customer_end_user.erasure_started',
      endUserId,
      `eue_${ulid()}`,
      '000001',
    ),
    true,
    alreadyFenced,
  );
  expect(alreadyFenced.at(-1)).toContain('"already_satisfied":1');
  await expect(
    pool.query(
      'SELECT count(*)::text AS count FROM end_user_erasure_workflows WHERE organization_id = $1 AND end_user_id = $2',
      [organizationId, endUserId],
    ),
  ).resolves.toMatchObject({ rows: [{ count: '1' }] });
  const sameOperation: string[] = [];
  await run(
    entry(
      'customer_end_user.erasure_started',
      endUserId,
      prior.operationId,
      '000002',
    ),
    true,
    sameOperation,
  );
  expect(sameOperation.at(-1)).toContain('"already_satisfied":1');

  await pool.query(
    `UPDATE end_user_erasure_steps SET status = 'completed' WHERE operation_id = $1`,
    [prior.operationId],
  );
  await pool.query(
    `UPDATE end_user_erasure_workflows SET status = 'completed', completed_at = now() WHERE operation_id = $1`,
    [prior.operationId],
  );
  const newOperationId = `eue_${ulid()}`;
  const recreated: string[] = [];
  await run(
    entry(
      'customer_end_user.erasure_started',
      endUserId,
      newOperationId,
      '000003',
    ),
    true,
    recreated,
  );
  expect(recreated.at(-1)).toContain('"applied":1');
  await expect(
    pool.query(
      'SELECT operation_id, status FROM end_user_erasure_workflows WHERE organization_id = $1 AND end_user_id = $2 ORDER BY created_at',
      [organizationId, endUserId],
    ),
  ).resolves.toMatchObject({
    rows: [
      { operation_id: prior.operationId, status: 'completed' },
      { operation_id: newOperationId, status: 'in_progress' },
    ],
  });
});
