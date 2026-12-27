import { execFileSync, spawnSync } from 'node:child_process';
import { createServer } from 'node:net';
import { freemem } from 'node:os';
import { resolve } from 'node:path';
import process from 'node:process';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { createTestSigningKey } from '../checks/jest/test-signing-key.cjs';

const TEST_FILE = /\.(?:spec|test)\.tsx?$/;
const BASE_ARGS = [
  '--isolate',
  '--smol',
  '--dots',
  '--timeout=30000',
  // Bun auto-loads .env; keep the lane hermetic (#1627).
  '--no-env-file',
  '--preload',
  './test/runtime-secret-env.ts',
  '--preload',
  './test/silence-nest-logger.ts',
  '--preload',
  './test/support/runtime/bun-jest-compat.ts',
  '--path-ignore-patterns=test/db/**',
  '--path-ignore-patterns=temp/**',
];

const CHANGED = '--changed=';
// Six workers peaked at 2.9 GB together on Bun 1.5.0, about 0.5 GB each.
const BYTES_PER_WORKER = 0.6 * 1024 ** 3;
const MAX_WORKERS = 6;
const LANE_PORT = 47_613;
const LANE_WAIT_MS = 15 * 60_000;

/**
 * Bun compares `--changed=<ref>` with the tip of the ref, so every commit that
 * lands on `origin/main` after a branch forked also selects the specs of code
 * the branch never touched. The fork point selects the branch's own changes:
 * committed, uncommitted and untracked. An unresolvable ref stays as given and
 * Bun reports it.
 *
 * @param {string} ref
 * @param {(ref: string) => string} [mergeBase]
 */
export function forkPoint(ref, mergeBase = gitMergeBase) {
  try {
    return mergeBase(ref) || ref;
  } catch {
    return ref;
  }
}

/** @param {string} ref */
function gitMergeBase(ref) {
  return execFileSync('git', ['merge-base', 'HEAD', ref], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  }).trim();
}

/** @param {NodeJS.ProcessEnv} env */
function isCi(env) {
  return env.CI !== undefined && env.CI !== '';
}

/**
 * Worker processes for the local unit lane, bounded by free memory because the
 * developer machines run several agents at once. CI keeps one process: its
 * flaky-test history compares runs of the same shape.
 *
 * @param {{env?: NodeJS.ProcessEnv, freeBytes?: number}} [options]
 */
export function testWorkers({ env = process.env, freeBytes = freemem() } = {}) {
  if (isCi(env)) return 1;
  return Math.min(
    MAX_WORKERS,
    Math.max(1, Math.floor(freeBytes / BYTES_PER_WORKER)),
  );
}

/**
 * Whether these arguments select the whole lane or everything a branch affects.
 * A focused spec, a directory or a watch session starts at once.
 * @param {string[]} args
 */
export function isBroadRun(args) {
  const built = buildBunTestArgs(args);
  return built.includes('.spec.ts') && !built.includes('--watch');
}

/**
 * Waits for this machine's one broad unit run. Several agents each running the
 * whole lane exhausted a 16 GB machine on 2026-12-26: four processes of about
 * 700 MB made every run slower and commands failed with "Out of memory".
 *
 * A listening loopback port is the lock, because the operating system releases
 * it however the holder dies, so there is no stale lock file to clean. Any other
 * bind error, or a wait past the limit, runs without the lock.
 *
 * @param {{port?: number, waitMs?: number, pollMs?: number, log?: (line: string) => void}} [options]
 * @returns {Promise<() => void>} releases the lane
 */
export async function acquireUnitLane({
  port = LANE_PORT,
  waitMs = LANE_WAIT_MS,
  pollMs = 1_000,
  log = console.error,
} = {}) {
  const deadline = Date.now() + waitMs;
  let announced = false;
  for (;;) {
    const server = createServer();
    /** @type {string | undefined} */
    const code = await new Promise((resolve) => {
      server.once('error', (/** @type {NodeJS.ErrnoException} */ error) =>
        resolve(error.code ?? 'UNKNOWN'),
      );
      server.listen({ host: '127.0.0.1', port, exclusive: true }, () =>
        resolve(undefined),
      );
    });
    if (code === undefined) return () => void server.close();
    if (code !== 'EADDRINUSE' || Date.now() >= deadline) {
      log(`[test] running without the unit lane lock (${code}).`);
      return () => undefined;
    }
    if (!announced) {
      log('[test] another broad unit run is active on this machine; waiting.');
      announced = true;
    }
    await delay(pollMs);
  }
}

/** @param {string[]} args @param {number} [workers] */
export function buildBunTestArgs(args, workers = 1) {
  const forwarded = (args[0] === '--' ? args.slice(1) : args).map((arg) =>
    arg.startsWith(CHANGED)
      ? `${CHANGED}${forkPoint(arg.slice(CHANGED.length))}`
      : arg,
  );
  const filters = forwarded.filter((arg) => TEST_FILE.test(arg));
  const options = forwarded.filter((arg) => !TEST_FILE.test(arg));
  const hasPositionalFilter = forwarded.some(
    (arg, index) => !arg.startsWith('-') && forwarded[index - 1] !== '-t',
  );

  return [
    'test',
    ...BASE_ARGS,
    ...(workers > 1 && !forwarded.includes('--watch')
      ? [`--parallel=${workers}`]
      : []),
    ...options,
    ...(!hasPositionalFilter ? ['.spec.ts'] : []),
    ...filters,
  ];
}

/** @param {string[]} args */
export function runBunTests(args) {
  return spawnSync('bun', buildBunTestArgs(args, testWorkers()), {
    stdio: 'inherit',
    env: {
      ...process.env,
      AIHUB_TEST_USER_ACCESS_JWT_PRIVATE_KEY: createTestSigningKey(),
    },
  });
}

if (
  process.argv[1] &&
  fileURLToPath(import.meta.url) === resolve(process.argv[1])
) {
  const args = process.argv.slice(2);
  const release =
    isBroadRun(args) && !isCi(process.env)
      ? await acquireUnitLane()
      : () => undefined;
  const result = runBunTests(args);
  release();
  if (result.error) console.error(result.error.message);
  process.exitCode = result.status ?? 1;
}
