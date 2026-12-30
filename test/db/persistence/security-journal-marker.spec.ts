import { Pool } from 'pg';
import { ulid } from 'ulid';

import {
  type SecurityJournalEntry,
  createPrismaRuntime,
  markSecurityJournalEntry,
} from '@/modules/persistence/persistence.module';
import {
  DATABASE_LANE_POSTGRES_TIMEOUTS,
  createTestPool,
  testDatabaseUrl,
} from '../shared/database';

const RUNTIME_ROLE = 'aihub_security_journal_marker_runtime';
const RUNTIME_PASSWORD = 'security-journal-marker-lane-password';
let admin: Pool;
let runtime: Pool;
let prisma: ReturnType<typeof createPrismaRuntime>;

async function dropRuntimeRole(): Promise<void> {
  const exists = await admin.query<{ exists: boolean }>(
    'SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = $1) AS exists',
    [RUNTIME_ROLE],
  );
  if (exists.rows[0]?.exists === true)
    await admin.query(`DROP OWNED BY ${RUNTIME_ROLE}`);
  await admin.query(`DROP ROLE IF EXISTS ${RUNTIME_ROLE}`);
}

beforeAll(async () => {
  admin = createTestPool();
  await dropRuntimeRole();
  await admin.query(
    `CREATE ROLE ${RUNTIME_ROLE} WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD '${RUNTIME_PASSWORD}'`,
  );
  await admin.query(`GRANT USAGE ON SCHEMA public TO ${RUNTIME_ROLE}`);
  await admin.query(
    `GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ${RUNTIME_ROLE}`,
  );
  await admin.query(
    `REVOKE SELECT, UPDATE, DELETE, TRUNCATE ON public.security_journal FROM ${RUNTIME_ROLE}`,
  );
  const runtimeUrl = new URL(testDatabaseUrl());
  runtimeUrl.username = RUNTIME_ROLE;
  runtimeUrl.password = RUNTIME_PASSWORD;
  runtime = new Pool({
    connectionString: runtimeUrl.toString(),
    max: 1,
    ...DATABASE_LANE_POSTGRES_TIMEOUTS,
  });
  prisma = createPrismaRuntime(runtime);
});

afterAll(async () => {
  await runtime.end();
  await dropRuntimeRole();
  await admin.end();
});

beforeEach(async () => {
  await admin.query('DELETE FROM security_journal');
});

describe('Security journal runtime marker INSERT', () => {
  const entry: SecurityJournalEntry = {
    act: 'organization.suspended',
    organizationId: 'org_local-development',
    state: {},
  };

  it('inserts a new marker with the runtime INSERT-only role', async () => {
    const id = `sj_${ulid()}`;
    const recordedAt = '2026-12-20T09:00:00.123456Z';
    await prisma.transaction(async (transaction) => {
      await expect(
        markSecurityJournalEntry(transaction, {
          id,
          entry,
          recordedAt,
        }),
      ).resolves.toBe(true);
    });
    const persisted = await admin.query<{ shipped_at: Date | null }>(
      'SELECT shipped_at FROM security_journal WHERE id = $1',
      [id],
    );
    expect(persisted.rows[0]?.shipped_at).not.toBeNull();
  });

  it('returns zero for an existing marker without read access', async () => {
    const id = `sj_${ulid()}`;
    const recordedAt = '2026-12-20T09:00:00.123456Z';
    await prisma.transaction(async (transaction) => {
      await markSecurityJournalEntry(transaction, {
        id,
        entry,
        recordedAt,
      });
    });
    await expect(
      prisma.transaction(async (transaction) => {
        await expect(
          markSecurityJournalEntry(transaction, {
            id,
            entry,
            recordedAt,
          }),
        ).resolves.toBe(false);
      }),
    ).resolves.toBeUndefined();
    await expect(
      runtime.query('SELECT id FROM security_journal'),
    ).rejects.toMatchObject({ code: '42501' });
  });

  it('rolls back the inserted marker with the caller transaction', async () => {
    const recordedAt = '2026-12-20T09:00:00.123456Z';
    const rolledBackId = `sj_${ulid()}`;
    const rollback = new Error('roll back caller transaction');
    await expect(
      prisma.transaction(async (transaction) => {
        await expect(
          markSecurityJournalEntry(transaction, {
            id: rolledBackId,
            entry,
            recordedAt,
          }),
        ).resolves.toBe(true);
        throw rollback;
      }),
    ).rejects.toBe(rollback);
    const missing = await admin.query(
      'SELECT 1 FROM security_journal WHERE id = $1',
      [rolledBackId],
    );
    expect(missing.rowCount).toBe(0);
  });

  it('preserves recorded_at microseconds', async () => {
    const id = `sj_${ulid()}`;
    const recordedAt = '2026-12-20T09:00:00.123456Z';
    await prisma.transaction(async (transaction) => {
      await markSecurityJournalEntry(transaction, {
        id,
        entry,
        recordedAt,
      });
    });
    const persisted = await admin.query<{ recorded_at: string }>(
      `SELECT to_char(recorded_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS recorded_at FROM security_journal WHERE id = $1`,
      [id],
    );
    expect(persisted.rows[0]?.recorded_at).toBe(recordedAt);
  });
});
