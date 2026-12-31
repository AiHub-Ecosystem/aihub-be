#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
/**
 * Emits the Prisma 8 contract consumed by the PostgreSQL runtime.
 *
 * The CLI remains a development dependency; generated contract artifacts live
 * in dist and are copied into the application image with the compiled code.
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';

const OUTPUT = 'dist/generated/prisma';
const STAMP = `${OUTPUT}/.contract-stamp`;
const inputHash = createHash('sha256')
  .update(readFileSync('prisma/schema.prisma'))
  .update(readFileSync('prisma.config.ts'))
  .update(readFileSync('package.json'))
  .digest('hex');

if (
  existsSync(`${OUTPUT}/contract.json`) &&
  existsSync(`${OUTPUT}/contract.d.ts`) &&
  existsSync(STAMP) &&
  readFileSync(STAMP, 'utf8') === `${inputHash}\n`
) {
  console.log('[prisma-contract] inputs unchanged; skipping generation.');
  process.exit(0);
}

const require = createRequire(import.meta.url);
const { prismaCliPath } = /** @type {{prismaCliPath: string}} */ (
  require('./prisma-tools.cjs')
);

const result = spawnSync(
  process.execPath,
  [
    prismaCliPath,
    'contract',
    'emit',
    '--config',
    'prisma.config.ts',
    '--output-path',
    OUTPUT,
    '--json',
  ],
  {
    stdio: 'inherit',
    env: {
      ...process.env,
      PRISMA_DISABLE_TELEMETRY: '1',
    },
  },
);

if (result.status !== 0) {
  console.error('Prisma contract generation failed.');
  process.exit(result.status ?? 1);
}

writeFileSync(STAMP, `${inputHash}\n`);
