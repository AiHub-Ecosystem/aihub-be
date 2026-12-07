import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import process from 'node:process';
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

/** @param {string[]} args */
export function buildBunTestArgs(args) {
  const forwarded = args[0] === '--' ? args.slice(1) : args;
  const filters = forwarded.filter((arg) => TEST_FILE.test(arg));
  const options = forwarded.filter((arg) => !TEST_FILE.test(arg));
  const hasPositionalFilter = forwarded.some(
    (arg, index) => !arg.startsWith('-') && forwarded[index - 1] !== '-t',
  );

  return [
    'test',
    ...BASE_ARGS,
    ...options,
    ...(!hasPositionalFilter ? ['.spec.ts'] : []),
    ...filters,
  ];
}

/** @param {string[]} args */
export function runBunTests(args) {
  return spawnSync('bun', buildBunTestArgs(args), {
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
  const result = runBunTests(process.argv.slice(2));
  if (result.error) console.error(result.error.message);
  process.exitCode = result.status ?? 1;
}
