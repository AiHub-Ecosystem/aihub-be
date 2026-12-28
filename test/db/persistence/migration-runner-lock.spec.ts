import { type ChildProcess, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { Client } from 'pg';

import { withOwnedPostgresDatabase } from '../../../scripts/checks/db-lane/ownership';
import {
  DATABASE_LANE_POSTGRES_TIMEOUTS,
  adminDatabaseUrl,
} from '../shared/database';

// Mirrors MIGRATION_LOCK_KEY in scripts/cli/migrate.mjs.
const MIGRATION_LOCK_KEY = [0x41494842, 0x4d494752];
const LOCK_DATABASE_NAME = 'aihub_migration_lock_lane';
const MIGRATOR_PATH = resolve('scripts/cli/migrate.mjs');

interface RunnerResult {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

function databaseUrlFor(name: string): string {
  const url = new URL(adminDatabaseUrl());
  url.pathname = `/${name}`;
  return url.toString();
}

async function withFreshDatabase<T>(
  run: (url: string, db: Client) => Promise<T>,
): Promise<T> {
  const url = databaseUrlFor(LOCK_DATABASE_NAME);
  const admin = new Client({
    connectionString: adminDatabaseUrl(),
    ...DATABASE_LANE_POSTGRES_TIMEOUTS,
  });
  await admin.connect();
  const adminName = new URL(adminDatabaseUrl()).pathname.slice(1);
  const drop = () =>
    withOwnedPostgresDatabase(admin, adminName, async () => {
      await admin.query(
        `DROP DATABASE IF EXISTS ${LOCK_DATABASE_NAME} WITH (FORCE)`,
      );
    });
  let db: Client | undefined;
  try {
    await withOwnedPostgresDatabase(admin, adminName, async () => {
      await drop();
      await admin.query(
        `CREATE DATABASE ${LOCK_DATABASE_NAME} TEMPLATE template0`,
      );
    });
    db = new Client({
      connectionString: url,
      ...DATABASE_LANE_POSTGRES_TIMEOUTS,
    });
    await db.connect();
    return await run(url, db);
  } finally {
    await db?.end().catch(() => undefined);
    try {
      await drop();
    } finally {
      await admin.end();
    }
  }
}

async function removeWorkdir(cwd: string): Promise<void> {
  for (let attempt = 0; attempt < 10; attempt += 1) {
    try {
      rmSync(cwd, { recursive: true, force: true });
      return;
    } catch (error) {
      if (attempt === 9) throw error;
      // real-timer-ok: Windows can hold the child's working directory briefly after exit.
      await new Promise((resolveWait) => setTimeout(resolveWait, 100));
    }
  }
}

async function withMigrationWorkdir<T>(
  files: Readonly<Record<string, string>>,
  run: (cwd: string) => Promise<T>,
): Promise<T> {
  mkdirSync(join(process.cwd(), 'temp'), { recursive: true });
  const cwd = mkdtempSync(join(process.cwd(), 'temp', 'migration-lock-'));
  try {
    for (const [name, sql] of Object.entries(files)) {
      const dir = join(cwd, 'prisma', 'migrations', name);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'migration.sql'), sql, 'utf8');
    }
    return await run(cwd);
  } finally {
    await removeWorkdir(cwd);
  }
}

function environment(databaseUrl: string, waitMs: number): NodeJS.ProcessEnv {
  return {
    ...process.env,
    DATABASE_URL: databaseUrl,
    // Never inherit runtime/Vault URLs: the runner must target this lane database.
    AIHUB_RUNTIME_CONNECTION_SECRETS_FILE: '',
    AIHUB_MIGRATION_SECRETS_FILE: '',
    AIHUB_MIGRATION_LOCK_WAIT_MS: String(waitMs),
  };
}

function startRunner(
  cwd: string,
  databaseUrl: string,
  options: { readonly waitMs?: number; readonly detached?: boolean } = {},
): { child: ChildProcess; result: Promise<RunnerResult> } {
  const child = spawn(process.execPath, [MIGRATOR_PATH], {
    cwd,
    env: environment(databaseUrl, options.waitMs ?? 10_000),
    stdio: options.detached === true ? 'ignore' : ['ignore', 'pipe', 'pipe'],
    detached: options.detached === true,
  });
  if (options.detached === true) {
    return { child, result: new Promise(() => undefined) };
  }
  let stdout = '';
  let stderr = '';
  child.stdout?.setEncoding('utf8').on('data', (chunk: string) => {
    stdout += chunk;
  });
  child.stderr?.setEncoding('utf8').on('data', (chunk: string) => {
    stderr += chunk;
  });
  const result = new Promise<RunnerResult>((resolveResult, reject) => {
    const timeout = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error('migration runner did not exit within 20s'));
    }, 20_000);
    child.on('error', reject);
    child.on('close', (status) => {
      clearTimeout(timeout);
      resolveResult({ status, stdout, stderr });
    });
  });
  return { child, result };
}

async function waitForLockState(
  db: Client,
  expected: 'held' | 'free',
  timeoutMs = 5_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const locks = await db.query<{ pid: number }>(
      `SELECT l.pid
       FROM pg_locks AS l
       JOIN pg_stat_activity AS a ON a.pid = l.pid
       WHERE l.locktype = 'advisory'
         AND l.objsubid = 2
         AND l.classid = $1
         AND l.objid = $2
         AND l.granted
         AND a.datname = $3
       LIMIT 1`,
      [...MIGRATION_LOCK_KEY, LOCK_DATABASE_NAME],
    );
    if (locks.rows.length > 0 === (expected === 'held')) return;
    // real-timer-ok: pace pg_locks polling while a separate runner process acquires or releases the lock.
    await new Promise((resolveWait) => setTimeout(resolveWait, 50));
  }
  throw new Error(
    `migration lock did not become ${expected} within ${timeoutMs}ms`,
  );
}

const TWO_MIGRATIONS = {
  '0001_init':
    'CREATE TABLE migration_lock_probe (id int PRIMARY KEY); INSERT INTO migration_lock_probe VALUES (1);',
  '0002_second': 'INSERT INTO migration_lock_probe VALUES (2);',
};

describe('migration runner whole-run database lock (#951)', () => {
  it('serializes concurrent runners on a fresh database before schema_migrations bootstrap', async () => {
    await withFreshDatabase(async (databaseUrl, db) => {
      await withMigrationWorkdir(TWO_MIGRATIONS, async (cwd) => {
        const holder = new Client({
          connectionString: databaseUrl,
          ...DATABASE_LANE_POSTGRES_TIMEOUTS,
        });
        await holder.connect();
        try {
          const acquired = await holder.query<{ acquired: boolean }>(
            'SELECT pg_try_advisory_lock($1, $2) AS acquired',
            MIGRATION_LOCK_KEY,
          );
          expect(acquired.rows[0]?.acquired).toBe(true);

          const blocked = await Promise.all([
            startRunner(cwd, databaseUrl, { waitMs: 300 }).result,
            startRunner(cwd, databaseUrl, { waitMs: 300 }).result,
          ]);
          for (const result of blocked) {
            expect(result.status).toBe(1);
            expect(result.stderr).toContain(
              'Another migration run holds the lock on this database',
            );
            expect(result.stdout).not.toContain('Applied');
          }
          const tables = await db.query<{
            schema_table: string | null;
            probe_table: string | null;
          }>(
            `SELECT to_regclass('schema_migrations')::text AS schema_table,
                    to_regclass('migration_lock_probe')::text AS probe_table`,
          );
          expect(tables.rows[0]?.schema_table).toBeNull();
          expect(tables.rows[0]?.probe_table).toBeNull();

          await holder.query(
            'SELECT pg_advisory_unlock($1, $2)',
            MIGRATION_LOCK_KEY,
          );
        } finally {
          await holder.end();
        }

        const concurrent = await Promise.all([
          startRunner(cwd, databaseUrl).result,
          startRunner(cwd, databaseUrl).result,
        ]);
        for (const result of concurrent) expect(result.status).toBe(0);
        expect(
          concurrent.reduce(
            (count, result) =>
              count +
              (result.stdout.match(/Applied 000[12]_[a-z]+\.sql/g)?.length ??
                0),
            0,
          ),
        ).toBe(2);

        const rows = await db.query<{ filename: string }>(
          'SELECT filename FROM schema_migrations ORDER BY filename',
        );
        expect(rows.rows.map((row) => row.filename)).toEqual([
          '0001_init.sql',
          '0002_second.sql',
        ]);
        const probe = await db.query<{ id: number }>(
          'SELECT id FROM migration_lock_probe ORDER BY id',
        );
        expect(probe.rows.map((row) => row.id)).toEqual([1, 2]);
      });
    });
  });

  it('shows contention and applies nothing while another runner holds the lock mid-migration', async () => {
    await withFreshDatabase(async (databaseUrl, db) => {
      await withMigrationWorkdir(
        {
          '0001_slow':
            // real-timer-ok: keep the transaction open past the competing runner's lock deadline.
            'SELECT pg_sleep(1.2); CREATE TABLE migration_lock_probe (id int PRIMARY KEY); INSERT INTO migration_lock_probe VALUES (1);',
        },
        async (cwd) => {
          const first = startRunner(cwd, databaseUrl, { waitMs: 10_000 });
          await waitForLockState(db, 'held');

          const second = await startRunner(cwd, databaseUrl, {
            waitMs: 300,
          }).result;
          expect(second.status).toBe(1);
          expect(second.stderr).toContain(
            'Another migration run holds the lock on this database',
          );
          expect(second.stdout).not.toContain('Applied');
          const during = await db.query<{ count: string }>(
            'SELECT count(*)::text AS count FROM schema_migrations',
          );
          expect(during.rows[0]?.count).toBe('0');

          expect((await first.result).status).toBe(0);
          const after = await db.query<{ filename: string }>(
            'SELECT filename FROM schema_migrations',
          );
          expect(after.rows.map((row) => row.filename)).toEqual([
            '0001_slow.sql',
          ]);
        },
      );
    });
  });

  it('keeps the lock after losing the controlling client and releases it when the runner dies', async () => {
    await withFreshDatabase(async (databaseUrl, db) => {
      await withMigrationWorkdir(
        {
          '0001_slow':
            // real-timer-ok: the detached runner must still be mid-transaction when killed after contention.
            'SELECT pg_sleep(2.5); CREATE TABLE migration_lock_probe (id int PRIMARY KEY);',
        },
        async (cwd) => {
          const first = startRunner(cwd, databaseUrl, { detached: true });
          first.child.unref();
          await waitForLockState(db, 'held');

          // The controlling spawn handle is gone, but the database session lives.
          const blocked = await startRunner(cwd, databaseUrl, {
            waitMs: 300,
          }).result;
          expect(blocked.status).toBe(1);
          expect(blocked.stderr).toContain(
            'Another migration run holds the lock on this database',
          );
          expect(blocked.stdout).not.toContain('Applied');

          first.child.kill('SIGKILL');
          await waitForLockState(db, 'free');
          const afterKill = await db.query<{ count: string }>(
            'SELECT count(*)::text AS count FROM schema_migrations',
          );
          expect(afterKill.rows[0]?.count).toBe('0');

          const retry = await startRunner(cwd, databaseUrl, {
            waitMs: 10_000,
          }).result;
          expect(retry.status).toBe(0);
          expect(retry.stdout).toContain('Applied 0001_slow.sql');
          const rows = await db.query<{ filename: string }>(
            'SELECT filename FROM schema_migrations',
          );
          expect(rows.rows.map((row) => row.filename)).toEqual([
            '0001_slow.sql',
          ]);
        },
      );
    });
  });
});
