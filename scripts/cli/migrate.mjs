import { existsSync } from 'node:fs';
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import process, { loadEnvFile } from 'node:process';

import { Client, DatabaseError } from 'pg';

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

async function loadConnection() {
  if (existsSync('.env')) loadEnvFile('.env');
  if (!existsSync(runtimeConnectionModule)) return;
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
    throw new MigrationError('runtime connection loader is unavailable');
  }
  loadRuntimeConnectionEnvironment({ env: process.env, target: 'operator' });
}

const MIGRATIONS_DIR = 'prisma/migrations';
// PostgreSQL scopes advisory locks to the connected database. The two-int key
// is fixed so every runner invocation on the same database interlocks.
const MIGRATION_LOCK_KEY = [0x41494842, 0x4d494752];
const DEFAULT_MIGRATION_LOCK_WAIT_MS = 30_000;
const MIGRATION_LOCK_POLL_MS = 100;

// Only locally constructed diagnostics may contain free text. PostgreSQL
// messages (including RAISE EXCEPTION) can contain SQL or connection data.
class MigrationError extends Error {}

const reasons = new Map([
  ['22012', 'division by zero'],
  ['23505', 'unique constraint violation'],
  ['23514', 'check constraint violation'],
  ['55P03', 'lock unavailable'],
  ['57P01', 'connection terminated by administrator'],
]);

/** @param {unknown} error */
function diagnostic(error) {
  if (error instanceof MigrationError) return error.message;
  if (
    error instanceof DatabaseError &&
    error.code !== undefined &&
    /^[A-Z0-9]{5}$/.test(error.code)
  ) {
    return `${reasons.get(error.code) ?? 'PostgreSQL error'}; SQLSTATE ${error.code}`;
  }
  const code = isRecord(error) ? error.code : undefined;
  if (
    typeof code === 'string' &&
    /^(ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EPIPE|ENOENT|EACCES)$/.test(
      code,
    )
  ) {
    return code;
  }
  if (
    error instanceof Error &&
    error.message === 'Connection terminated unexpectedly'
  ) {
    return 'connection terminated unexpectedly';
  }
  return 'operation failed without a recognized error code';
}

/** @param {unknown} error */
function confirmedRejection(error) {
  return (
    error instanceof DatabaseError &&
    error.severity === 'ERROR' &&
    error.code !== undefined &&
    !error.code.startsWith('08') &&
    error.code !== '40003'
  );
}

/** @returns {number} */
function migrationLockWaitMs() {
  const raw = process.env.AIHUB_MIGRATION_LOCK_WAIT_MS?.trim() ?? '';
  if (raw === '') return DEFAULT_MIGRATION_LOCK_WAIT_MS;
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new MigrationError(
      'AIHUB_MIGRATION_LOCK_WAIT_MS must be a non-negative integer',
    );
  }
  return parsed;
}

/** @param {number} ms @returns {Promise<void>} */
async function sleep(ms) {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

/** @param {Client} client @returns {Promise<Array<{filename: string, path: string}>>} */
async function pendingMigrations(client) {
  const entries = await readdir(MIGRATIONS_DIR, { withFileTypes: true });
  const migrations = entries
    .filter((entry) => entry.isDirectory())
    .map((entry) => ({
      filename: `${entry.name}.sql`,
      path: join(MIGRATIONS_DIR, entry.name, 'migration.sql'),
    }))
    .sort((left, right) => left.filename.localeCompare(right.filename));

  const applied = /** @type {import('pg').QueryResult<{filename: string}>} */ (
    await client.query('SELECT filename FROM schema_migrations')
  );
  const appliedNames = new Set(applied.rows.map((row) => row.filename));

  return migrations.filter(({ filename }) => !appliedNames.has(filename));
}

async function createClient() {
  await loadConnection();
  const databaseUrl = process.env.DATABASE_URL;
  if (databaseUrl === undefined || databaseUrl.trim().length === 0) {
    throw new MigrationError('DATABASE_URL is required');
  }
  const runtimeDatabaseScope =
    process.env.AIHUB_RUNTIME_DATABASE_SCOPE?.trim() ?? '';

  return new Client({
    connectionString: databaseUrl,
    application_name:
      'aihub-be:' +
      (runtimeDatabaseScope === '' ? 'production' : runtimeDatabaseScope) +
      ':migration',
    connectionTimeoutMillis: 1_000,
    statement_timeout: 300_000,
    lock_timeout: 30_000,
    idle_in_transaction_session_timeout: 60_000,
  });
}

let phase = 'configuration';
let filename = '';
let failed = false;

/** @param {unknown} error */
function reportFailure(error) {
  // A socket error can reach both the event listener and the query promise.
  if (failed) return;
  failed = true;
  process.exitCode = 1;
  const file = filename === '' ? '' : ` ${filename}:`;
  const guidance =
    phase === 'COMMIT' && !confirmedRejection(error)
      ? '; commit outcome unknown; check schema_migrations or rerun the migration command'
      : '';
  console.error(
    `Migration failed:${file} ${diagnostic(error)}; phase=${phase}${guidance}`,
  );
}

/** @param {string} next */
function enterPhase(next) {
  if (failed) throw new Error('migration session failed');
  phase = next;
}

/** @param {Client} lockClient */
async function migrate(lockClient) {
  let lockHeld = false;
  let inTransaction = false;
  lockClient.on('error', reportFailure);
  try {
    // A session-level advisory lock owns the whole run: it starts before table
    // bootstrap, spans the applied-file read and every file transaction, and is
    // released by unlock or by session end when the process dies.
    const waitMs = migrationLockWaitMs();
    enterPhase('connect');
    await lockClient.connect();
    const deadline = Date.now() + waitMs;
    for (;;) {
      enterPhase('lock');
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
        throw new MigrationError(
          `Another migration run holds the lock on this database (waited ${waitMs}ms)`,
        );
      }
      await sleep(Math.min(MIGRATION_LOCK_POLL_MS, remaining));
    }

    // Bootstraps itself rather than living as migration 0001, so a fresh
    // database and one that predates this tracking table both converge here.
    enterPhase('bootstrap');
    await lockClient.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        filename   text PRIMARY KEY,
        applied_at timestamptz NOT NULL DEFAULT now()
      )
    `);

    enterPhase('read-ledger');
    const pending = await pendingMigrations(lockClient);

    if (pending.length === 0) {
      console.log('No pending migrations');
    }

    for (const migration of pending) {
      filename = migration.filename;
      enterPhase('read-file');
      const sql = await readFile(migration.path, 'utf8');
      enterPhase('BEGIN');
      await lockClient.query('BEGIN');
      inTransaction = true;
      enterPhase('DDL');
      await lockClient.query(sql);
      enterPhase('write-ledger');
      await lockClient.query(
        'INSERT INTO schema_migrations (filename) VALUES ($1)',
        [migration.filename],
      );
      enterPhase('COMMIT');
      await lockClient.query('COMMIT');
      inTransaction = false;
      enterPhase('committed');
      console.log(`Applied ${migration.filename}`);
      filename = '';
    }
  } catch (error) {
    reportFailure(error);
    if (inTransaction) {
      await lockClient.query('ROLLBACK').catch(reportFailure);
    }
  } finally {
    if (lockHeld) {
      phase = 'unlock';
      await lockClient
        .query('SELECT pg_advisory_unlock($1, $2)', MIGRATION_LOCK_KEY)
        .catch(reportFailure);
    }
    phase = 'close';
    await lockClient.end().catch(reportFailure);
  }
}

await createClient().then(migrate).catch(reportFailure);
if (!failed) console.log('Database migration complete');
