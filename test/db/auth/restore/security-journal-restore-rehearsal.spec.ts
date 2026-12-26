import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from 'pg';
import { ulid } from 'ulid';

import { runSecurityJournalReapplyCommand } from '@/cli/commands/restore/security-journal-reapply';
import { PostgresOrganizationStatusRepository } from '@/modules/identity/organizations/infrastructure/postgres-organization-status.repository';
import { createPostgresIdentityClient } from '@/modules/identity/shared/infrastructure/postgres/postgres-identity.client';
import {
  DATABASE_LANE_POSTGRES_TIMEOUTS,
  adminDatabaseUrl,
} from '../../shared/database';
import { createFixturePrismaClient } from '../../shared/fixture-prisma-client';
import { createOwnedSandboxDatabase } from '../../shared/owned-sandbox-database';
import {
  prepareTenantIsolationTestRoles,
  releaseTenantIsolationTestRoles,
} from '../../shared/tenant-isolation-test-roles';

const RESTORE_POINT = '2026-12-20T09:00:00.000Z';
const LIVE_DATABASE = 'aihub_journal_rehearsal_live';
const RESTORED_DATABASE = 'aihub_journal_rehearsal_restored';

const selectSql = readFileSync(
  'scripts/ops/backups/security-journal-select.sql',
  'utf8',
);
const payloadSql = readFileSync(
  'scripts/ops/backups/security-journal-payload.sql',
  'utf8',
);

async function expectCompletedReplay(
  replay: () => Promise<{ unresolved: number }>,
  output: string[],
): Promise<void> {
  try {
    expect(await replay()).toEqual({ unresolved: 0 });
  } catch (error) {
    throw new Error(`replay outcome lines:\n${output.join('\n')}`, {
      cause: error,
    });
  }
}

async function grantRuntimePrivileges(databaseName: string): Promise<void> {
  const databaseUrl = new URL(adminDatabaseUrl());
  databaseUrl.pathname = `/${databaseName}`;
  const client = new Client({
    connectionString: databaseUrl.toString(),
    ...DATABASE_LANE_POSTGRES_TIMEOUTS,
  });
  await client.connect();
  try {
    await client.query(
      'GRANT USAGE ON SCHEMA public TO aihub_production_runtime',
    );
    await client.query(
      'GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO aihub_production_runtime',
    );
    await client.query(
      'GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO aihub_production_runtime',
    );
    await client.query(
      'GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO aihub_production_runtime',
    );
    await client.query(
      'REVOKE UPDATE, DELETE, TRUNCATE ON public.organization_audit_events FROM aihub_production_runtime',
    );
    await client.query(
      'REVOKE SELECT, UPDATE, DELETE, TRUNCATE ON public.security_journal FROM aihub_production_runtime',
    );
  } finally {
    await client.end();
  }
}

let live: Awaited<ReturnType<typeof createOwnedSandboxDatabase>> | undefined;
let restored:
  | Awaited<ReturnType<typeof createOwnedSandboxDatabase>>
  | undefined;
let liveIdentity: ReturnType<typeof createPostgresIdentityClient> | undefined;
let restoredRuntime: ReturnType<typeof createFixturePrismaClient> | undefined;
let restoredIdentity:
  | ReturnType<typeof createPostgresIdentityClient>
  | undefined;
let actor: string;
let actorId: string;
let organizationId: string;
let heldOrganizationId: string;

beforeAll(async () => {
  const admin = new Client({ connectionString: adminDatabaseUrl() });
  await admin.connect();
  try {
    await prepareTenantIsolationTestRoles(admin);
  } finally {
    await admin.end();
  }

  live = await createOwnedSandboxDatabase('Security journal rehearsal live', {
    databaseName: LIVE_DATABASE,
  });
  actor = `rehearsal-${ulid().slice(0, 20).toLowerCase()}`;
  actorId = `usr_${ulid()}`;
  organizationId = `org_rehearsal_${ulid()}`;
  heldOrganizationId = `org_rehearsal_${ulid()}`;
  await live.pool.query(
    `INSERT INTO user_accounts (id, username, status, created_at, updated_at)
     VALUES ($1, $2, 'active', clock_timestamp(), clock_timestamp())`,
    [actorId, actor],
  );
  await live.pool.query(
    `INSERT INTO organizations (id, name, status, entitlements, rate_limit_rpm,
       max_concurrent, monthly_request_quota, hard_stop_on_quota)
     VALUES ($1, 'Restore rehearsal', 'active', ARRAY[]::text[], 60, 5, 100, false)`,
    [organizationId],
  );
  await live.pool.query(
    `INSERT INTO organization_members (organization_id, user_account_id, role, status)
     SELECT $1, id, 'owner', 'active' FROM user_accounts WHERE username = $2`,
    [organizationId, actor],
  );
  await live.pool.query(
    `INSERT INTO organizations (id, name, status, entitlements, rate_limit_rpm,
       max_concurrent, monthly_request_quota, hard_stop_on_quota)
     VALUES ($1, 'Held rehearsal', 'active', ARRAY[]::text[], 60, 5, 100, false)`,
    [heldOrganizationId],
  );
  liveIdentity = createPostgresIdentityClient(live.connectionString);
  await new PostgresOrganizationStatusRepository(
    liveIdentity,
    async () => {},
  ).setOrganizationStatus({
    organizationId: heldOrganizationId,
    actorUsername: actor,
    status: 'suspended',
    requestId: `req_${ulid()}`,
    occurredAt: new Date('2026-12-20T08:30:00.000Z'),
  });
  await liveIdentity.close();
  liveIdentity = undefined;

  await live.closeConnections();
  restored = await createOwnedSandboxDatabase(
    'Security journal rehearsal restored snapshot',
    { databaseName: RESTORED_DATABASE, templateName: LIVE_DATABASE },
  );
  live.reopen();
  await grantRuntimePrivileges(RESTORED_DATABASE);
  const restoredUrl = new URL(restored.connectionString);
  restoredUrl.searchParams.set('options', '-c role=aihub_production_runtime');
  restoredRuntime = createFixturePrismaClient(restoredUrl.toString());
  restoredIdentity = createPostgresIdentityClient(restoredUrl.toString());
  const liveUrl = live.connectionString;
  liveIdentity = createPostgresIdentityClient(liveUrl);
});

async function snapshot(database: NonNullable<typeof restored>) {
  const organizationIds = [organizationId, heldOrganizationId];
  const [organization, membership, audit, journal] = await Promise.all([
    database.pool.query(
      'SELECT id, status FROM organizations WHERE id = ANY($1::text[])',
      [organizationIds],
    ),
    database.pool.query(
      'SELECT organization_id, user_account_id, role, status FROM organization_members WHERE organization_id = ANY($1::text[])',
      [organizationIds],
    ),
    database.pool.query(
      'SELECT action, detail FROM organization_audit_events WHERE organization_id = ANY($1::text[])',
      [organizationIds],
    ),
    database.pool.query(
      'SELECT id, act, organization_id, user_account_id, state, shipped_at FROM security_journal WHERE organization_id = ANY($1::text[])',
      [organizationIds],
    ),
  ]);
  return {
    organization: organization.rows.sort((a, b) =>
      JSON.stringify(a).localeCompare(JSON.stringify(b)),
    ),
    membership: membership.rows.sort((a, b) =>
      JSON.stringify(a).localeCompare(JSON.stringify(b)),
    ),
    audit: audit.rows.sort((a, b) =>
      JSON.stringify(a).localeCompare(JSON.stringify(b)),
    ),
    journal: journal.rows.sort((a, b) =>
      JSON.stringify(a).localeCompare(JSON.stringify(b)),
    ),
  };
}

afterAll(async () => {
  const admin = new Client({ connectionString: adminDatabaseUrl() });
  await releaseTenantIsolationTestRoles(admin, async () => {
    await Promise.allSettled([
      liveIdentity?.close(),
      restoredIdentity?.close(),
      restoredRuntime?.close(),
    ]);
    const databases = await Promise.allSettled([
      restored?.close(),
      live?.close(),
    ]);
    if (databases.some(({ status }) => status === 'rejected'))
      throw new Error('failed to drop an owned rehearsal database');
  });
});

it('replays a shipped suspension from a real live database into its restored clone', async () => {
  const database = live;
  const client = liveIdentity;
  const runtime = restoredRuntime;
  const identity = restoredIdentity;
  if (
    database === undefined ||
    client === undefined ||
    runtime === undefined ||
    identity === undefined
  )
    throw new Error('rehearsal databases are unavailable');

  const status = new PostgresOrganizationStatusRepository(
    client,
    async () => {},
  );
  const restoredStatus = new PostgresOrganizationStatusRepository(
    identity,
    async () => {},
  );
  await expect(status.isActive(organizationId)).resolves.toBe(true);
  await expect(restoredStatus.isActive(organizationId)).resolves.toBe(true);
  await expect(
    status.setOrganizationStatus({
      organizationId,
      actorUsername: actor,
      status: 'suspended',
      requestId: `req_${ulid()}`,
      occurredAt: new Date(),
    }),
  ).resolves.toMatchObject({ kind: 'changed' });

  const ids = (
    await database.pool.query<{ id: string }>(
      selectSql.replace(/:'batch_size'/, "'100'"),
    )
  ).rows.map(({ id }) => id);
  expect(ids).toHaveLength(2);
  expect(ids[0]).toMatch(/^sj_[0-9A-HJKMNP-TV-Z]{26}$/);
  const exported = await database.pool.query<{ json_build_object: string }>(
    payloadSql.replace(/:'ids'/g, `'${ids.join(',')}'`),
  );
  const payload = exported.rows
    .map(({ json_build_object }) => json_build_object)
    .map((line) => {
      const record = JSON.parse(line) as Record<string, unknown>;
      return JSON.stringify({ ...record, database: 'aihub' });
    })
    .join('\n');
  const markerDirectory = mkdtempSync(
    join(tmpdir(), 'security-journal-rehearsal-'),
  );
  const markerPath = join(markerDirectory, 'fence');
  writeFileSync(
    markerPath,
    `restore_point=${RESTORE_POINT}\nfence_time=2026-12-20T09:10:00.000Z\n`,
  );
  const lines: string[] = [];
  const run = (apply: boolean) =>
    runSecurityJournalReapplyCommand({
      databaseUrl: restored!.connectionString,
      database: 'aihub',
      actor,
      since: RESTORE_POINT,
      apply,
      allowEmpty: false,
      payload,
      client: runtime,
      env: { AIHUB_RESTORE_FENCE_MARKER: markerPath },
      emit: (line) => lines.push(line),
    });
  try {
    const before = await snapshot(restored!);
    await expectCompletedReplay(() => run(false), lines);
    expect(JSON.parse(lines.at(-1) ?? 'null')).toEqual({
      event: 'security_journal_reapply',
      mode: 'preview',
      held: 1,
      cancelled: 0,
      nothing_to_do: 0,
      applied: 0,
      would_apply: 1,
      already_satisfied: 0,
      absent: 0,
      unresolved: 0,
      withdrawn: 0,
    });
    expect(lines.join('\n')).not.toContain(actor);
    await expect(snapshot(restored!)).resolves.toEqual(before);

    await expectCompletedReplay(() => run(true), lines);
    expect(JSON.parse(lines.at(-1) ?? 'null')).toEqual({
      event: 'security_journal_reapply',
      mode: 'apply',
      held: 1,
      cancelled: 0,
      nothing_to_do: 0,
      applied: 1,
      would_apply: 0,
      already_satisfied: 0,
      absent: 0,
      unresolved: 0,
      withdrawn: 0,
    });
    await expect(restoredStatus.isActive(organizationId)).resolves.toBe(false);
    const recordId = payload
      .split('\n')
      .map(
        (line) => JSON.parse(line) as { id: string; organization_id: string },
      )
      .find((record) => record.organization_id === organizationId)?.id;
    if (recordId === undefined)
      throw new Error('replayed journal entry is missing');
    const firstApply = await restored!.pool.query<{
      id: string;
      act: string;
      organization_id: string;
      user_account_id: string | null;
      state: Record<string, unknown>;
      shipped_at: Date | null;
    }>(
      `SELECT id, act, organization_id, user_account_id, state, shipped_at
       FROM security_journal WHERE id = $1`,
      [recordId],
    );
    expect(firstApply.rows).toHaveLength(1);
    expect(firstApply.rows[0]).toMatchObject({
      id: recordId,
      act: 'organization.suspended',
      organization_id: organizationId,
      user_account_id: null,
      state: {},
    });
    expect(firstApply.rows[0]?.shipped_at).toBeInstanceOf(Date);
    expect(await snapshot(restored!)).toMatchObject({
      organization: [
        { id: heldOrganizationId, status: 'suspended' },
        { id: organizationId, status: 'suspended' },
      ].sort((a, b) => a.id.localeCompare(b.id)),
      membership: [
        {
          organization_id: organizationId,
          user_account_id: actorId,
          role: 'owner',
          status: 'active',
        },
      ],
      audit: [
        {
          action: 'organization.suspended',
          detail: {},
        },
        {
          action: 'organization.suspended',
          detail: {},
        },
      ],
    });
    const afterFirstApply = await snapshot(restored!);
    await expectCompletedReplay(() => run(true), lines);
    expect(JSON.parse(lines.at(-1) ?? 'null')).toEqual({
      event: 'security_journal_reapply',
      mode: 'apply',
      held: 2,
      cancelled: 0,
      nothing_to_do: 0,
      applied: 0,
      would_apply: 0,
      already_satisfied: 0,
      absent: 0,
      unresolved: 0,
      withdrawn: 0,
    });
    expect(lines.join('\n')).not.toContain(actor);
    await expect(snapshot(restored!)).resolves.toEqual(afterFirstApply);
  } finally {
    rmSync(markerDirectory, { recursive: true, force: true });
  }
});
