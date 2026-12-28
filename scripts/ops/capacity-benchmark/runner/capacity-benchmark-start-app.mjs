import { Buffer } from 'node:buffer';
import { mkdir } from 'node:fs/promises';
import process from 'node:process';

if (process.env.BENCHMARK_CPU_PROFILE_ENABLED === 'true') {
  await mkdir('/tmp/aihub-cpu-profile', { recursive: true });
}

const encodedKey = process.env.AIHUB_BENCHMARK_JWT_PRIVATE_KEY_B64;
if (encodedKey === undefined || encodedKey.length === 0) {
  throw new Error('benchmark JWT key was not provided');
}

process.env.AIHUB_USER_ACCESS_JWT_PRIVATE_KEY = Buffer.from(
  encodedKey,
  'base64',
).toString('utf8');
delete process.env.AIHUB_BENCHMARK_JWT_PRIVATE_KEY_B64;

if (process.argv[2] === 'scripts/cli/cli.mjs') {
  process.argv = [
    process.argv[0],
    '/app/scripts/cli/cli.mjs',
    ...process.argv.slice(3),
  ];
  await import(/** @type {any} */ ('/app/scripts/cli/cli.mjs'));
} else {
  await import(
    /** @type {any} */ ('/app/scripts/runtime/runtime-entrypoint.mjs')
  );
}
