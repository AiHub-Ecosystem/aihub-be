#!/usr/bin/env node
/**
 * Schema/migration drift contract (ADR-0088, #40).
 *
 * `prisma/schema.prisma` describes the control-plane schema, and
 * `prisma/migrations/` builds it. They are two copies of one thing, so this
 * file decides what "they disagree" means and runs the comparison against a
 * scratch database replayed from the migrations. `check-prisma-drift.mjs` is the CLI over
 * it, and the database lane exercises it against the real migration history.
 *
 * A strict schema-only contract verification is clean when the replayed SQL
 * migrations and emitted Prisma contract describe the same database.
 */
const childProcess = /** @type {typeof import('node:child_process')} */ (
  require('node:child_process')
);
const { spawnSync } = childProcess;
const { performance } = require('node:perf_hooks');
const pg = /** @type {typeof import('pg')} */ (require('pg'));
const { Client } = pg;

const PRISMA_CLI = require('../../generate/prisma-tools.cjs').prismaCliPath;
const PRISMA_CHECK_TIMEOUT_MS = 120_000;
const POSTGRES_TIMEOUTS = {
  connectionTimeoutMillis: 10_000,
  query_timeout: 30_000,
  statement_timeout: 25_000,
  lock_timeout: 15_000,
};

const SCRATCH_DATABASE_NAME = 'aihub_prisma_drift';

/**
 * A pure function of Prisma's JSON verification output, so a spec can pin
 * both directions without PostgreSQL.
 */
/** @param {string} output @returns {string[]} */
function driftStatements(output) {
  const result =
    /** @type {{result: {outcome: string; unclaimed?: string[]}; diagnostics: {code: string; summary: string}[]}} */ (
      JSON.parse(output)
    );
  if (result.result.outcome === 'match') return [];

  return [
    ...(result.result.unclaimed ?? []).map(
      (element) => `Unclaimed database element: ${element}`,
    ),
    ...result.diagnostics.map(({ code, summary }) => `${code}: ${summary}`),
  ];
}

/** @param {string} adminUrl @param {string} name */
function scratchDatabaseUrl(adminUrl, name) {
  const url = new URL(adminUrl);
  url.pathname = `/${name}`;
  return url.toString();
}

/**
 * Host and database only. The admin URL carries a password, so it never
 * reaches an error message or a log line.
 */
/** @param {string} adminUrl */
function adminTarget(adminUrl) {
  const admin = new URL(adminUrl);
  return `${admin.host}${admin.pathname}`;
}

/** @param {string} message */
function redactDatabaseUrls(message) {
  return message.replace(
    /(?:postgres(?:ql)?|prisma\+postgres):\/\/[^\s"'`<>]+/gi,
    '<redacted database URL>',
  );
}

/** @template T @param {string} phase @param {() => Promise<T>} work @returns {Promise<T>} */
async function timePhase(phase, work) {
  const startedAt = performance.now();
  try {
    return await work();
  } catch (error) {
    const message = error instanceof Error ? error.message : 'unknown error';
    throw new Error(`${phase} failed: ${redactDatabaseUrls(message)}`);
  } finally {
    console.info(
      `[db-lane] ${phase}: ${((performance.now() - startedAt) / 1_000).toFixed(2)}s`,
    );
  }
}

/**
 * @param {{command: string, args: string[], timeoutMs: number, phase: string, cwd?: string, env?: NodeJS.ProcessEnv}} options
 * @returns {string}
 */
function runDiffProcess({ command, args, timeoutMs, phase, cwd, env }) {
  const startedAt = performance.now();
  try {
    const result = spawnSync(command, args, {
      cwd,
      encoding: 'utf8',
      env,
      timeout: timeoutMs,
    });

    if (
      result.error &&
      /** @type {{ code?: string }} */ (result.error).code === 'ETIMEDOUT'
    ) {
      throw new Error(`${phase} timed out after ${timeoutMs}ms`);
    }
    if (result.error) {
      throw new Error(`${phase} could not start: ${result.error.message}`);
    }
    // Prisma db verify exits 4 after completing verification with findings.
    if (result.status !== 0 && result.status !== 4) {
      const details = redactDatabaseUrls(result.stderr || result.stdout || '');
      throw new Error(
        `${phase} failed with exit code ${result.status}${details ? `: ${details}` : ''}`,
      );
    }

    return result.stdout;
  } finally {
    console.info(
      `[db-lane] ${phase}: ${((performance.now() - startedAt) / 1_000).toFixed(2)}s`,
    );
  }
}

/** @template T @param {string} adminUrl @param {(admin: import('pg').Client) => Promise<T>} work @returns {Promise<T>} */
async function withAdmin(adminUrl, work) {
  const admin = new Client({
    connectionString: adminUrl,
    ...POSTGRES_TIMEOUTS,
  });
  let connected = false;
  try {
    try {
      await admin.connect();
      connected = true;
    } catch {
      throw new Error(
        `The drift check needs PostgreSQL at ${adminTarget(adminUrl)}.`,
      );
    }
    return await work(admin);
  } finally {
    if (connected) await admin.end();
  }
}

/**
 * Replays checked-in SQL migrations into a scratch database and verifies the
 * emitted Prisma contract against it. The scratch database is dropped, so a
 * developer's working database is never touched.
 */
/**
 * @param {{adminUrl: string, scratchName?: string}} options
 * @returns {Promise<string[]>}
 */
async function driftAgainstMigrations({
  adminUrl,
  scratchName = SCRATCH_DATABASE_NAME,
}) {
  let cleanupRequired = false;
  /** @type {unknown} */
  let failure;
  /** @type {string[]} */
  let drifted = [];

  try {
    await timePhase('drift scratch database creation', async () =>
      withAdmin(adminUrl, async (admin) => {
        cleanupRequired = true;
        await admin.query(
          `DROP DATABASE IF EXISTS ${scratchName} WITH (FORCE)`,
        );
        await admin.query(`CREATE DATABASE ${scratchName}`);
      }),
    );

    const scratchUrl = scratchDatabaseUrl(adminUrl, scratchName);
    runDiffProcess({
      command: process.execPath,
      args: ['scripts/cli/migrate.mjs'],
      timeoutMs: PRISMA_CHECK_TIMEOUT_MS,
      phase: 'AIHUB SQL migration replay',
      env: { ...process.env, DATABASE_URL: scratchUrl },
    });
    const output = runDiffProcess({
      command: process.execPath,
      args: [
        PRISMA_CLI,
        'db',
        'verify',
        '--db',
        scratchUrl,
        '--schema-only',
        '--strict',
        '--config',
        'prisma.config.ts',
        '--json',
      ],
      timeoutMs: PRISMA_CHECK_TIMEOUT_MS,
      phase: 'Prisma contract verification',
    });
    drifted = driftStatements(output);
  } catch (error) {
    failure = error;
  }

  if (cleanupRequired) {
    try {
      await timePhase('drift scratch database cleanup', async () =>
        withAdmin(adminUrl, async (admin) => {
          await admin.query(
            `DROP DATABASE IF EXISTS ${scratchName} WITH (FORCE)`,
          );
        }),
      );
    } catch (cleanupError) {
      failure =
        failure === undefined
          ? cleanupError
          : new AggregateError(
              [failure, cleanupError],
              'Prisma drift check failed and scratch database cleanup also failed.',
            );
    }
  }

  if (failure !== undefined) {
    throw failure instanceof Error
      ? failure
      : new Error('Unknown error', { cause: failure });
  }
  return drifted;
}

module.exports = { driftStatements, driftAgainstMigrations, runDiffProcess };
