import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Pool } from 'pg';
import { ulid } from 'ulid';

import { isRecord } from '@/common/is-record';
import { createEmailPayloadCipher } from '@/modules/auth/email-delivery/infrastructure/payload-cipher/email-payload-cipher';
import {
  type OwnedSandboxDatabase,
  createOwnedSandboxDatabase,
} from '../../shared/owned-sandbox-database';

const CURRENT_KEY = Buffer.alloc(32, 3).toString('base64');
const cipher = createEmailPayloadCipher({
  currentKeyId: 'current',
  keys: { current: CURRENT_KEY },
});
const foreignCipher = createEmailPayloadCipher({
  currentKeyId: 'unseen-2026-11',
  keys: { 'unseen-2026-11': randomBytes(32).toString('base64') },
});
const HOUR = 60 * 60 * 1000;
const MINUTE = 60 * 1000;

function sandboxDatabaseUrl(): string {
  if (ownedSandbox === undefined)
    throw new Error('the sandbox database is unavailable');
  return ownedSandbox.connectionString;
}

let ownedSandbox: OwnedSandboxDatabase | undefined;
let pool: Pool | undefined;
let restorePoint: Date;
let markerPath: string;

function sandboxPool(): Pool {
  if (pool === undefined)
    throw new Error('the sandbox database is unavailable');
  return pool;
}

beforeAll(async () => {
  ownedSandbox = await createOwnedSandboxDatabase(
    'email:restore-recover CLI spec',
  );
  pool = ownedSandbox.pool;
  restorePoint = new Date(Date.now() - HOUR);
  const fenceTime = new Date(restorePoint.getTime() + 30 * MINUTE);
  markerPath = join(
    mkdtempSync(join(tmpdir(), 'email-restore-recover-cli-')),
    'fence',
  );
  writeFileSync(
    markerPath,
    `restore_point=${restorePoint.toISOString()}\nfence_time=${fenceTime.toISOString()}\n`,
  );
});

afterAll(async () => {
  if (ownedSandbox !== undefined) await ownedSandbox.close();
});

beforeEach(async () => {
  await sandboxPool().query('DELETE FROM email_delivery_requests');
});

function seededCreatedAt(): Date {
  return new Date(restorePoint.getTime() - 30 * MINUTE);
}

async function seedVerification(): Promise<string> {
  const id = `edr_${ulid()}`;
  const kind = 'verification_email';
  const payload = {
    email: 'cli-token@example.com',
    token: `raw-token-${ulid()}`,
    expiresAt: new Date(restorePoint.getTime() + 24 * HOUR).toISOString(),
  };
  await sandboxPool().query(
    `INSERT INTO email_delivery_requests
       (id, kind, status, payload_ciphertext, created_at)
     VALUES ($1, $2, 'queued', $3, $4)`,
    [
      id,
      kind,
      cipher.encrypt(JSON.stringify(payload), { id, kind }),
      seededCreatedAt(),
    ],
  );
  return id;
}

async function seedBlockedNotice(): Promise<string> {
  const id = `edr_${ulid()}`;
  const kind = 'password_changed_notification';
  await sandboxPool().query(
    `INSERT INTO email_delivery_requests
       (id, kind, status, payload_ciphertext, created_at)
     VALUES ($1, $2, 'queued', $3, $4)`,
    [
      id,
      kind,
      foreignCipher.encrypt(
        JSON.stringify({ email: 'cli-blocked@example.com' }),
        {
          id,
          kind,
        },
      ),
      seededCreatedAt(),
    ],
  );
  return id;
}

async function storedRow(id: string): Promise<{
  status: string;
  cancel_reason: string | null;
  payload_ciphertext: string | null;
}> {
  const { rows } = await sandboxPool().query<{
    status: string;
    cancel_reason: string | null;
    payload_ciphertext: string | null;
  }>(
    `SELECT status, cancel_reason, payload_ciphertext
     FROM email_delivery_requests WHERE id = $1`,
    [id],
  );
  const row = rows[0];
  if (row === undefined) throw new Error('expected a stored request');
  return row;
}

function parseLine(line: string): Record<string, unknown> {
  const value: unknown = JSON.parse(line);
  if (!isRecord(value)) throw new Error('expected a JSON object line');
  return value;
}

function runCli(
  args: readonly string[],
): Promise<{ status: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(
      'node',
      ['scripts/cli/cli.mjs', 'email:restore-recover', ...args],
      {
        env: {
          ...process.env,
          DATABASE_URL: sandboxDatabaseUrl(),
          AIHUB_RESTORE_FENCE_MARKER: markerPath,
          AIHUB_RUNTIME_CONNECTION_SECRETS_FILE: '',
          AIHUB_RUNTIME_SECRET_SOURCE: 'env',
          EMAIL_OUTBOX_CURRENT_KEY_ID: 'current',
          EMAIL_OUTBOX_KEYS: JSON.stringify({ current: CURRENT_KEY }),
        },
        timeout: 20_000,
      },
      (error, stdout, stderr) => {
        resolve({
          status:
            typeof error?.code === 'number'
              ? error.code
              : error === null
                ? 0
                : 1,
          stdout,
          stderr,
        });
      },
    );
  });
}

function baseArgs(): string[] {
  return [
    '--actor',
    'ops-alice',
    '--restore-point',
    restorePoint.toISOString(),
  ];
}

describe('email:restore-recover CLI wiring', () => {
  it('refuses a missing --target on the Sandbox database in both modes', async () => {
    const id = await seedVerification();

    const dry = await runCli(baseArgs());
    expect(dry.status).toBe(2);
    expect(dry.stderr).toContain('Invalid CLI arguments');

    const apply = await runCli([...baseArgs(), '--apply', 'true']);
    expect(apply.status).toBe(1);
    expect(apply.stderr).toContain(
      '--target sandbox is required for this write',
    );
    expect(await storedRow(id)).toMatchObject({ status: 'queued' });
  });

  it('refuses --dry-run without --apply true', async () => {
    const id = await seedVerification();

    const result = await runCli([
      ...baseArgs(),
      '--target',
      'sandbox',
      '--dry-run',
      'true',
    ]);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain('Invalid CLI arguments');
    expect(await storedRow(id)).toMatchObject({ status: 'queued' });
  });

  it('prints a dry run by default and changes no row', async () => {
    const id = await seedVerification();

    const result = await runCli([...baseArgs(), '--target', 'sandbox']);
    expect(result.status).toBe(0);
    expect(result.stderr).toContain('"deployment":"sandbox"');
    const output = parseLine(result.stdout.trim());
    expect(output).toMatchObject({
      event: 'email_restore_recover',
      mode: 'dry_run',
      actor: 'ops-alice',
      restore_point: restorePoint.toISOString(),
      cancelled: 0,
      planned_cancellations: 1,
      cancellations: [
        {
          id,
          kind: 'verification_email',
          reason: 'restore_token_invalidated',
        },
      ],
      written: false,
      blocked: false,
    });
    const row = await storedRow(id);
    expect(row.status).toBe('queued');
    expect(row.payload_ciphertext).not.toBeNull();
  });

  it('cancels the row with --apply true', async () => {
    const id = await seedVerification();

    const result = await runCli([
      ...baseArgs(),
      '--target',
      'sandbox',
      '--apply',
      'true',
    ]);
    expect(result.status).toBe(0);
    const output = parseLine(result.stdout.trim());
    expect(output).toMatchObject({
      event: 'email_restore_recover',
      mode: 'apply',
      cancelled: 1,
      planned_cancellations: 1,
      written: true,
      blocked: false,
    });
    expect(await storedRow(id)).toMatchObject({
      status: 'cancelled',
      cancel_reason: 'restore_token_invalidated',
      payload_ciphertext: null,
    });
  });

  it('exits non-zero on a blocked apply and leaves the row queued', async () => {
    const id = await seedBlockedNotice();

    const result = await runCli([
      ...baseArgs(),
      '--target',
      'sandbox',
      '--apply',
      'true',
    ]);
    expect(result.status).toBe(1);
    const output = parseLine(result.stdout.trim());
    expect(output).toMatchObject({
      event: 'email_restore_recover',
      mode: 'apply',
      cancelled: 0,
      planned_cancellations: 0,
      blocked_missing_key: 1,
      missing_key_versions: ['unseen-2026-11'],
      written: false,
      blocked: true,
    });
    expect(result.stderr).toContain(
      'email:restore-recover blocked: missing payload key version(s) unseen-2026-11',
    );
    const row = await storedRow(id);
    expect(row.status).toBe('queued');
    expect(row.payload_ciphertext).not.toBeNull();
  });
});
