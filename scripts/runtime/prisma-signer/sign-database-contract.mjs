import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { Pool } from 'pg';

const scope = process.env['AIHUB_RUNTIME_DATABASE_SCOPE'];
const connectionString = process.env['DATABASE_URL'];
const runtimeRoles =
  scope === 'production'
    ? ['aihub_production_runtime', 'aihub_sandbox_reader', 'aihub_email_budget']
    : scope === 'sandbox'
      ? ['aihub_sandbox_runtime']
      : undefined;

if (runtimeRoles === undefined || connectionString === undefined) {
  throw new Error(
    'database scope and owner connection are required for signing',
  );
}

const cli = spawnSync(
  process.execPath,
  [
    resolve('node_modules/prisma/dist/prisma.js'),
    'db',
    'sign',
    '--no-advance-ref',
  ],
  { env: process.env, stdio: 'inherit' },
);
if (cli.error !== undefined) throw cli.error;
if (cli.status !== 0) {
  process.exitCode = cli.status ?? 1;
} else {
  const roles = runtimeRoles.join(', ');
  const pool = new Pool({ connectionString, max: 1 });
  try {
    await pool.query(`GRANT USAGE ON SCHEMA prisma TO ${roles}`);
    await pool.query(`GRANT SELECT ON TABLE prisma.signatures TO ${roles}`);
  } catch {
    throw new Error('failed to grant runtime access to Prisma signatures');
  } finally {
    await pool.end();
  }
}
