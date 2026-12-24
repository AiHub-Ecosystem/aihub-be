import { Pool } from 'pg';
import { ulid } from 'ulid';

import { PostgresOrganizationStatusRepository } from '@/modules/identity/organizations/infrastructure/postgres-organization-status.repository';
import { createPostgresIdentityClient } from '@/modules/identity/shared/infrastructure/postgres/postgres-identity.client';
import { withFailingSecurityJournal } from '../../support/security-journal';

import {
  DATABASE_LANE_POSTGRES_TIMEOUTS,
  createTestPool,
  resetIdentityTables,
  testDatabaseUrl,
  waitForBlockedBy,
} from '../shared/database';

const RUNTIME_ROLE = 'aihub_security_journal_test_runtime';
const RUNTIME_PASSWORD = 'security-journal-lane-password';

let pool: Pool;
let runtime: Pool;

function errorCode(error: unknown): string | undefined {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    return String(error.code);
  }
  return undefined;
}

async function dropRuntimeRole(): Promise<void> {
  const existing = await pool.query<{ exists: boolean }>(
    'SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = $1) AS exists',
    [RUNTIME_ROLE],
  );
  if (existing.rows[0]?.exists === true) {
    await pool.query(`DROP OWNED BY ${RUNTIME_ROLE}`);
  }
  await pool.query(`DROP ROLE IF EXISTS ${RUNTIME_ROLE}`);
}

beforeAll(async () => {
  pool = createTestPool();
  await dropRuntimeRole();
  await pool.query(
    `CREATE ROLE ${RUNTIME_ROLE} WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD '${RUNTIME_PASSWORD}'`,
  );
  await pool.query(`GRANT USAGE ON SCHEMA public TO ${RUNTIME_ROLE}`);
  await pool.query(
    `GRANT SELECT, INSERT, UPDATE, DELETE, TRUNCATE ON public.security_journal TO ${RUNTIME_ROLE}`,
  );
  await pool.query(
    `REVOKE SELECT, UPDATE, DELETE, TRUNCATE ON public.security_journal FROM ${RUNTIME_ROLE}`,
  );

  const runtimeUrl = new URL(testDatabaseUrl());
  runtimeUrl.username = RUNTIME_ROLE;
  runtimeUrl.password = RUNTIME_PASSWORD;
  runtime = new Pool({
    connectionString: runtimeUrl.toString(),
    max: 2,
    ...DATABASE_LANE_POSTGRES_TIMEOUTS,
  });
});

afterAll(async () => {
  await runtime.end();
  await dropRuntimeRole();
  await pool.end();
});

let organizationId: string;
let operatorId: string;

beforeEach(async () => {
  await resetIdentityTables(pool);
  organizationId = `org_${ulid()}`;
  await pool.query(
    `INSERT INTO organizations
       (id, name, entitlements, rate_limit_rpm, max_concurrent,
        monthly_request_quota, hard_stop_on_quota)
     VALUES ($1, 'Acme', ARRAY['writing'], 60, 5, 100, true)`,
    [organizationId],
  );
  operatorId = `usr_${ulid()}`;
  await pool.query(
    `INSERT INTO user_accounts (id, username, status, created_at, updated_at)
     VALUES ($1, $2, 'active', now(), now())`,
    [operatorId, `ops-${ulid().toLowerCase()}`],
  );
});

async function operatorUsername(): Promise<string> {
  const row = await pool.query<{ username: string }>(
    'SELECT username FROM user_accounts WHERE id = $1',
    [operatorId],
  );
  return row.rows[0]?.username ?? '';
}

describe('security_journal database behavior', () => {
  it('writes the journal row with the act in one transaction and rolls both back on journal failure', async () => {
    const url =
      (pool.options as { connectionString?: string }).connectionString ?? '';
    const client = createPostgresIdentityClient(url);
    try {
      const username = await operatorUsername();
      const repository = new PostgresOrganizationStatusRepository(client, () =>
        client.close(),
      );
      const input = {
        organizationId,
        actorUsername: username,
        status: 'suspended' as const,
        requestId: `req_${ulid()}`,
        occurredAt: new Date(),
      };

      await expect(
        repository.setOrganizationStatus(input),
      ).resolves.toMatchObject({ kind: 'changed' });

      const written = await pool.query<{
        act: string;
        organization_id: string | null;
        user_account_id: string | null;
        recorded_at: Date;
        state: unknown;
        shipped_at: Date | null;
      }>(
        `SELECT act, organization_id, user_account_id, recorded_at, state, shipped_at
         FROM security_journal WHERE organization_id = $1`,
        [organizationId],
      );
      expect(written.rows).toHaveLength(1);
      expect(written.rows[0]).toMatchObject({
        act: 'organization.suspended',
        organization_id: organizationId,
        user_account_id: null,
        state: {},
        shipped_at: null,
      });
      expect(written.rows[0]?.recorded_at).toBeInstanceOf(Date);
    } finally {
      await client.close();
    }
  });

  it('rolls back the act when the journal insert fails in the same transaction', async () => {
    const url =
      (pool.options as { connectionString?: string }).connectionString ?? '';
    const client = createPostgresIdentityClient(url);
    try {
      const failing = withFailingSecurityJournal(client);
      const repository = new PostgresOrganizationStatusRepository(
        failing,
        async () => undefined,
      );
      const username = await operatorUsername();

      await expect(
        repository.setOrganizationStatus({
          organizationId,
          actorUsername: username,
          status: 'suspended',
          requestId: `req_${ulid()}`,
          occurredAt: new Date(),
        }),
      ).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });

      const organization = await pool.query<{ status: string }>(
        'SELECT status FROM organizations WHERE id = $1',
        [organizationId],
      );
      expect(organization.rows[0]?.status).toBe('active');
      const audit = await pool.query<{ count: number }>(
        'SELECT count(*)::int AS count FROM organization_audit_events WHERE organization_id = $1',
        [organizationId],
      );
      expect(audit.rows[0]?.count).toBe(0);
      const journal = await pool.query<{ count: number }>(
        'SELECT count(*)::int AS count FROM security_journal WHERE organization_id = $1',
        [organizationId],
      );
      expect(journal.rows[0]?.count).toBe(0);
    } finally {
      await client.close();
    }
  });

  it('records one subject entries in lock order using clock_timestamp() at INSERT time', async () => {
    const first = await pool.connect();
    const second = await pool.connect();
    try {
      const firstId = `sj_${ulid()}`;
      const secondId = `sj_${ulid()}`;

      await second.query('BEGIN');
      await second.query('SELECT now()');

      await first.query('BEGIN');
      await first.query(
        'SELECT id FROM organizations WHERE id = $1 FOR UPDATE',
        [organizationId],
      );
      const holder = await first.query<{ pid: number }>(
        'SELECT pg_backend_pid() AS pid',
      );

      const lock = second.query(
        'SELECT id FROM organizations WHERE id = $1 FOR UPDATE',
        [organizationId],
      );
      const secondDone = lock
        .then(() =>
          second.query(
            `INSERT INTO security_journal (id, act, organization_id, state)
             VALUES ($1, 'organization.restored', $2, '{}'::jsonb)`,
            [secondId, organizationId],
          ),
        )
        .then(() => second.query('COMMIT'));

      await waitForBlockedBy(pool, holder.rows[0]?.pid);
      await first.query(
        `INSERT INTO security_journal (id, act, organization_id, state)
         VALUES ($1, 'organization.suspended', $2, '{}'::jsonb)`,
        [firstId, organizationId],
      );
      await first.query('COMMIT');
      await secondDone;

      const rows = await pool.query<{ id: string; recorded_at: Date }>(
        `SELECT id, recorded_at FROM security_journal
         WHERE organization_id = $1 ORDER BY recorded_at, id`,
        [organizationId],
      );
      expect(rows.rows.map((row) => row.id)).toEqual([firstId, secondId]);
    } finally {
      first.release();
      second.release();
    }
  });

  it('lets the runtime role insert but refuses SELECT, UPDATE, DELETE and TRUNCATE with 42501', async () => {
    const id = `sj_${ulid()}`;
    await runtime.query(
      `INSERT INTO security_journal (id, act, organization_id, state)
       VALUES ($1, 'organization.suspended', $2, '{}'::jsonb)`,
      [id, organizationId],
    );

    const statements = [
      `SELECT id FROM security_journal WHERE id = '${id}'`,
      `UPDATE security_journal SET shipped_at = now() WHERE id = '${id}'`,
      `DELETE FROM security_journal WHERE id = '${id}'`,
      'TRUNCATE security_journal',
      `INSERT INTO security_journal (id, act, organization_id, state)
       VALUES ('sj_${ulid()}', 'organization.suspended', '${organizationId}', '{}'::jsonb)
       RETURNING id`,
    ];

    for (const statement of statements) {
      let caught: unknown;
      try {
        await runtime.query(statement);
      } catch (error) {
        caught = error;
      }
      expect({ statement, code: errorCode(caught) }).toEqual({
        statement,
        code: '42501',
      });
    }
  });
});
