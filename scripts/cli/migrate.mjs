import { existsSync } from 'node:fs';
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import process, { loadEnvFile } from 'node:process';

import { Client, Pool } from 'pg';

if (existsSync('.env')) {
  loadEnvFile('.env');
}

const runtimeConnectionModule = new URL(
  '../../dist/modules/secrets/infrastructure/runtime-connection.environment.js',
  import.meta.url,
);

/** @param {unknown} value @returns {value is Record<string, unknown>} */
function isRecord(value) {
  return typeof value === 'object' && value !== null;
}

/** @param {unknown} value @returns {value is (options: {env: NodeJS.ProcessEnv; target?: string}) => void} */
function isRuntimeConnectionLoader(value) {
  return typeof value === 'function';
}

if (existsSync(runtimeConnectionModule)) {
  const runtimeConnection = /** @type {unknown} */ (
    await import(runtimeConnectionModule.href)
  );
  const defaultExport = isRecord(runtimeConnection)
    ? runtimeConnection.default
    : undefined;
  const directLoader = isRecord(runtimeConnection)
    ? runtimeConnection.loadRuntimeConnectionEnvironment
    : undefined;
  const defaultLoader = isRecord(defaultExport)
    ? defaultExport.loadRuntimeConnectionEnvironment
    : undefined;
  const loadRuntimeConnectionEnvironment = isRuntimeConnectionLoader(
    directLoader,
  )
    ? directLoader
    : isRuntimeConnectionLoader(defaultLoader)
      ? defaultLoader
      : undefined;
  if (loadRuntimeConnectionEnvironment === undefined) {
    throw new Error('runtime connection loader is unavailable');
  }
  loadRuntimeConnectionEnvironment({ env: process.env, target: 'operator' });
}

const databaseUrl = process.env.DATABASE_URL;
if (databaseUrl === undefined || databaseUrl.trim().length === 0) {
  console.error('DATABASE_URL is required');
  process.exit(1);
}

const MIGRATIONS_DIR = 'prisma/migrations';
// PostgreSQL scopes advisory locks to the connected database. The two-int key
// is fixed so every runner invocation on the same database interlocks.
const MIGRATION_LOCK_KEY = [0x41494842, 0x4d494752];
const DEFAULT_MIGRATION_LOCK_WAIT_MS = 30_000;
const MIGRATION_LOCK_POLL_MS = 100;

/** @returns {number} */
function migrationLockWaitMs() {
  const raw = process.env.AIHUB_MIGRATION_LOCK_WAIT_MS?.trim() ?? '';
  if (raw === '') return DEFAULT_MIGRATION_LOCK_WAIT_MS;
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new Error(
      'AIHUB_MIGRATION_LOCK_WAIT_MS must be a non-negative integer',
    );
  }
  return parsed;
}

/** @param {number} ms @returns {Promise<void>} */
async function sleep(ms) {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

/** @param {Pool} pool @returns {Promise<Array<{filename: string, path: string}>>} */
async function pendingMigrations(pool) {
  const entries = await readdir(MIGRATIONS_DIR, { withFileTypes: true });
  const migrations = entries
    .filter((entry) => entry.isDirectory())
    .map((entry) => ({
      filename: `${entry.name}.sql`,
      path: join(MIGRATIONS_DIR, entry.name, 'migration.sql'),
    }))
    .sort((left, right) => left.filename.localeCompare(right.filename));

  const applied = /** @type {import('pg').QueryResult<{filename: string}>} */ (
    await pool.query('SELECT filename FROM schema_migrations')
  );
  const appliedNames = new Set(applied.rows.map((row) => row.filename));

  return migrations.filter(({ filename }) => !appliedNames.has(filename));
}

const runtimeDatabaseScope =
  process.env.AIHUB_RUNTIME_DATABASE_SCOPE?.trim() ?? '';

const connectionOptions = {
  connectionString: databaseUrl,
  application_name:
    'aihub-be:' +
    (runtimeDatabaseScope === '' ? 'production' : runtimeDatabaseScope) +
    ':migration',
  connectionTimeoutMillis: 1_000,
  idleTimeoutMillis: 30_000,
  statement_timeout: 300_000,
  lock_timeout: 30_000,
  idle_in_transaction_session_timeout: 60_000,
};
const lockClient = new Client(connectionOptions);
let lockHeld = false;
/** @type {Pool | undefined} */
let pool;

try {
  // A session-level advisory lock owns the whole run: it starts before table
  // bootstrap, spans the applied-file read and every file transaction, and is
  // released by unlock or by session end when the process dies.
  await lockClient.connect();
  const waitMs = migrationLockWaitMs();
  const deadline = Date.now() + waitMs;
  for (;;) {
    const acquired =
      /** @type {import('pg').QueryResult<{acquired: boolean}>} */ (
        await lockClient.query(
          'SELECT pg_try_advisory_lock($1, $2) AS acquired',
          MIGRATION_LOCK_KEY,
        )
      );
    if (acquired.rows[0]?.acquired) {
      lockHeld = true;
      break;
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      throw new Error(
        `Another migration run holds the lock on this database (waited ${waitMs}ms)`,
      );
    }
    await sleep(Math.min(MIGRATION_LOCK_POLL_MS, remaining));
  }

  pool = new Pool({ ...connectionOptions, max: 1 });

  // Bootstraps itself rather than living as migration 0001, so a fresh
  // database and one that predates this tracking table both converge here.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      filename   text PRIMARY KEY,
      applied_at timestamptz NOT NULL DEFAULT now()
    )
  `);

  const pending = await pendingMigrations(pool);

  if (pending.length === 0) {
    console.log('No pending migrations');
  }

  for (const migration of pending) {
    const sql = await readFile(migration.path, 'utf8');
    const client = await pool.connect();

    try {
      await client.query('BEGIN');
      await client.query(sql);
      await client.query(
        'INSERT INTO schema_migrations (filename) VALUES ($1)',
        [migration.filename],
      );
      await client.query('COMMIT');
      console.log(`Applied ${migration.filename}`);
    } catch (error) {
      await client.query('ROLLBACK');
      throw new Error(`Migration failed: ${migration.filename}`, {
        cause: error,
      });
    } finally {
      client.release();
    }
  }

  console.log('Database migration complete');
} catch (error) {
  // A migration wraps the driver error in `cause`; without it the log names
  // the file that failed and nothing about why.
  console.error(
    error instanceof Error
      ? `${error.message}${
          error.cause instanceof Error ? `: ${error.cause.message}` : ''
        }`
      : 'Migration failed',
  );
  process.exitCode = 1;
} finally {
  if (lockHeld) {
    await lockClient
      .query('SELECT pg_advisory_unlock($1, $2)', MIGRATION_LOCK_KEY)
      .catch(() => undefined);
  }
  await lockClient.end().catch(() => undefined);
  await pool?.end();
}
