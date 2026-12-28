import { execFileSync, spawn } from 'node:child_process';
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
  options: { readonly waitMs?: number; readonly fault?: string } = {},
): { result: Promise<RunnerResult> } {
  const args =
    options.fault === undefined
      ? [MIGRATOR_PATH]
      : [
          '--require',
          resolve('test/db/persistence/migration-disconnect.cjs'),
          MIGRATOR_PATH,
          options.fault,
        ];
  const child = spawn(process.execPath, args, {
    cwd,
    env: environment(databaseUrl, options.waitMs ?? 10_000),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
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
  return { result };
}

async function waitForLockState(
  db: Client,
  expected: 'running migration' | 'free',
  timeoutMs = 5_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const locks = await db.query<{ waiting: boolean }>(
      `SELECT pg_backend_pid() = ANY(pg_blocking_pids(l.pid)) AS waiting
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
    if (expected === 'free' && locks.rows.length === 0) return;
    if (expected === 'running migration' && locks.rows[0]?.waiting === true) {
      return;
    }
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

const BLOCKED_MIGRATIONS = {
  '0001_init': TWO_MIGRATIONS['0001_init'],
  '0002_slow':
    'INSERT INTO migration_lock_probe VALUES (2); SELECT pg_advisory_xact_lock(951);',
};

async function expectContention(db: Client, cwd: string, databaseUrl: string) {
  // The session holding the runner lock must be blocked by this test inside file two.
  await waitForLockState(db, 'running migration');
  const blocked = await startRunner(cwd, databaseUrl, { waitMs: 300 }).result;
  expect(blocked.status).toBe(1);
  expect(blocked.stderr).toContain(
    'Another migration run holds the lock on this database',
  );
  expect(blocked.stdout).not.toContain('Applied');
}

async function expectProgress(db: Client, complete: boolean) {
  const history = await db.query<{ filename: string }>(
    'SELECT filename FROM schema_migrations ORDER BY filename',
  );
  expect(history.rows.map((row) => row.filename)).toEqual(
    complete ? ['0001_init.sql', '0002_slow.sql'] : ['0001_init.sql'],
  );
  const probe = await db.query<{ id: number }>(
    'SELECT id FROM migration_lock_probe ORDER BY id',
  );
  expect(probe.rows.map((row) => row.id)).toEqual(complete ? [1, 2] : [1]);
}

describe('migration runner serialization and recovery (#951, #2205)', () => {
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
      await withMigrationWorkdir(BLOCKED_MIGRATIONS, async (cwd) => {
        await db.query('SELECT pg_advisory_lock(951)');
        const first = startRunner(cwd, databaseUrl);
        try {
          await expectContention(db, cwd, databaseUrl);
          await expectProgress(db, false);
        } finally {
          await db.query('SELECT pg_advisory_unlock(951)');
          expect((await first.result).status).toBe(0);
        }
        await expectProgress(db, true);
      });
    });
  });

  it('keeps the lock after losing the controlling client and releases it when the runner dies', async () => {
    await withFreshDatabase(async (databaseUrl, db) => {
      await withMigrationWorkdir(BLOCKED_MIGRATIONS, async (cwd) => {
        await db.query('SELECT pg_advisory_lock(951)');
        // The helper exits before execFileSync returns; its runner stays alive.
        const pid = Number(
          execFileSync(
            process.execPath,
            [
              '--eval',
              `const { spawn } = require('node:child_process');
             const child = spawn(process.execPath, [process.argv[1]], {
               detached: true, stdio: 'ignore',
             });
             child.on('spawn', () => console.log(child.pid));
             child.unref();`,
              MIGRATOR_PATH,
            ],
            {
              cwd,
              env: environment(databaseUrl, 10_000),
              encoding: 'utf8',
              timeout: 5_000,
            },
          ),
        );
        if (!Number.isSafeInteger(pid) || pid <= 0) {
          throw new Error('migration controller did not report a runner PID');
        }
        try {
          await expectContention(db, cwd, databaseUrl);
        } finally {
          try {
            process.kill(pid, 'SIGKILL');
          } finally {
            await db.query('SELECT pg_advisory_unlock(951)');
          }
        }
        await waitForLockState(db, 'free');
        await expectProgress(db, false);
        const retry = await startRunner(cwd, databaseUrl, { waitMs: 0 }).result;
        expect(retry.status).toBe(0);
        expect(retry.stdout).not.toContain('Applied 0001_init.sql');
        expect(retry.stdout).toContain('Applied 0002_slow.sql');
        await expectProgress(db, true);
      });
    });
  });

  it.each(['before-commit', 'after-commit'])(
    'resolves an unconfirmed COMMIT from the ledger on retry: %s',
    async (fault) => {
      await withFreshDatabase(async (databaseUrl, db) => {
        await withMigrationWorkdir(TWO_MIGRATIONS, async (cwd) => {
          const failed = await startRunner(cwd, databaseUrl, { fault }).result;
          expectFailure(failed, 'COMMIT');
          expect(failed.stderr).toContain('commit outcome unknown');
          expect(failed.stderr).toContain('schema_migrations');
          expect(failed.stdout).not.toContain('Applied');
          if (fault === 'before-commit') await expectUnapplied(db);
          else await expectProgress(db, false);

          const retry = await startRunner(cwd, databaseUrl, { waitMs: 0 })
            .result;
          expect(retry.status).toBe(0);
          expect(retry.stdout.includes('Applied 0001_init.sql')).toBe(
            fault === 'before-commit',
          );
          expect(retry.stdout).toContain('Applied 0002_second.sql');
          expect(retry.stdout).toContain('Database migration complete');
          const rows = await db.query(
            'SELECT id FROM migration_lock_probe ORDER BY id',
          );
          expect(rows.rows).toEqual([{ id: 1 }, { id: 2 }]);
        });
      });
    },
  );

  it.each([
    ['DDL', '57P01', 'SELECT pg_terminate_backend(pg_backend_pid());'],
    [
      'COMMIT',
      '23505',
      'CREATE TABLE deferred_probe (id int UNIQUE DEFERRABLE INITIALLY DEFERRED); INSERT INTO deferred_probe VALUES (1), (1);',
    ],
    ['DDL', 'P0001', "DO $$ BEGIN RAISE EXCEPTION 'SQL-CANARY'; END $$;"],
    [
      'write-ledger',
      '23514',
      'ALTER TABLE schema_migrations ADD CONSTRAINT reject_entry CHECK (false);',
    ],
  ])(
    'reports %s failure with SQLSTATE %s without leaking SQL or claiming an unknown commit',
    async (phase, code, sql) => {
      await withFreshDatabase(async (databaseUrl, db) => {
        await withMigrationWorkdir(
          { '0001_init': TWO_MIGRATIONS['0001_init'] + sql },
          async (cwd) => {
            const failed = await startRunner(cwd, databaseUrl).result;
            expectFailure(failed, phase);
            expect(failed.stderr).not.toContain('commit outcome unknown');
            expect(failed.stderr).toContain(`SQLSTATE ${code}`);
            await expectUnapplied(db);
          },
        );
      });
    },
  );

  it('handles an idle session error while waiting for the runner lock', async () => {
    await withFreshDatabase(async (databaseUrl, db) => {
      await db.query('SELECT pg_advisory_lock($1, $2)', MIGRATION_LOCK_KEY);
      await withMigrationWorkdir(TWO_MIGRATIONS, async (cwd) => {
        const failed = await startRunner(cwd, databaseUrl, {
          fault: 'idle',
          waitMs: 1500,
        }).result;
        expectFailure(failed, 'lock');
        expect(failed.stderr).toContain('ECONNRESET');
        expect(failed.stderr).not.toContain('Another migration run');
      });
    });
  });

  it('fails on close after acknowledged commits without reporting uncertainty', async () => {
    await withFreshDatabase(async (databaseUrl) => {
      await withMigrationWorkdir(TWO_MIGRATIONS, async (cwd) => {
        const failed = await startRunner(cwd, databaseUrl, { fault: 'close' })
          .result;
        expectFailure(failed, 'close');
        expect(failed.stdout).toContain('Applied 0002_second.sql');
        expect(failed.stderr).not.toContain('commit outcome unknown');
      });
    });
  });

  it.each(['normal', 'rollback'])(
    'preserves a failed SQL migration, releases the lock, and allows retry: %s',
    async (fault) => {
      await withFreshDatabase(async (databaseUrl, db) => {
        await withMigrationWorkdir(
          {
            '0001_init': `${TWO_MIGRATIONS['0001_init']} SELECT 1 / 0;`,
          },
          async (cwd) => {
            const failed = await startRunner(cwd, databaseUrl, { fault })
              .result;
            expectFailure(failed, 'DDL');
            expect(failed.stderr).toContain(
              'Migration failed: 0001_init.sql: division by zero',
            );
            await expectUnapplied(db);
          },
        );
        await withMigrationWorkdir(TWO_MIGRATIONS, async (cwd) => {
          const retry = await startRunner(cwd, databaseUrl, { waitMs: 0 })
            .result;
          expect(retry.status).toBe(0);
          expect(retry.stdout).toContain('Applied 0001_init.sql');
          expect(retry.stdout).toContain('Applied 0002_second.sql');
        });
      });
    },
  );
});

function expectFailure(result: RunnerResult, phase: string) {
  expect(result.status).toBe(1);
  expect(result.stderr).toContain(`phase=${phase}`);
  const file = phase === 'lock' || phase === 'close' ? '' : ' 0001_init.sql:';
  expect(result.stderr).toContain(`Migration failed:${file}`);
  expect(result.stdout).not.toContain('Database migration complete');
  expect(result.stderr + result.stdout).not.toMatch(
    /Unhandled|SQL-CANARY|secret-canary|postgres:\/\/|CREATE TABLE/,
  );
}

async function expectUnapplied(db: Client): Promise<void> {
  const result = await db.query<{ count: string; probe: string | null }>(`
    SELECT count(*)::text AS count, to_regclass('migration_lock_probe')::text AS probe
    FROM schema_migrations
  `);
  expect(result.rows).toEqual([{ count: '0', probe: null }]);
}
