import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { ARGON2ID_DUMMY_HASH } from '@/modules/auth/local-credentials/application/argon2id-parameters';
import { ulid } from 'ulid';

import {
  type OwnedSandboxDatabase,
  createOwnedSandboxDatabase,
} from '../shared/owned-sandbox-database';

const RESTORE_POINT = new Date(Date.now() - 60 * 60 * 1000);
const sandboxBucket = 'aihub-sandbox-user-assets';
const preload = `import { createRequire } from 'node:module';
const { S3Client } = createRequire(process.cwd() + '/package.json')('@aws-sdk/client-s3');
S3Client.prototype.send = async function(command) {
  if (command.input.Bucket !== process.env.CLI_EXPECTED_BUCKET) throw new Error('wrong Avatar bucket');
  const name = command.constructor.name;
  if (name === 'ListObjectsV2Command') return { Contents: [], IsTruncated: false };
  if (name === 'DeleteObjectCommand') return {};
  if (name === 'HeadObjectCommand') throw Object.assign(new Error('absent'), { name: 'NotFound' });
  throw new Error('unexpected S3 operation');
};`;
let sandbox: OwnedSandboxDatabase | undefined;
let markerPath: string;
let markerDirectory: string;
let actorId: string;
let actorName: string;

function cli(
  args: readonly string[],
  payload: string,
): Promise<{ status: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const database = sandbox;
    if (database === undefined) {
      reject(new Error('the sandbox database is unavailable'));
      return;
    }
    const child = spawn(
      process.execPath,
      [
        `--import=data:text/javascript,${encodeURIComponent(preload)}`,
        'scripts/cli/cli.mjs',
        'restore:reapply',
        ...args,
      ],
      {
        cwd: process.cwd(),
        env: {
          ...process.env,
          DATABASE_URL: database.connectionString,
          AIHUB_RESTORE_FENCE_MARKER: markerPath,
          AIHUB_RUNTIME_CONNECTION_SECRETS_FILE: '',
          AIHUB_RUNTIME_SECRET_SOURCE: 'env',
          AIHUB_RUNTIME_DATABASE_SCOPE: 'sandbox',
          SEAWEEDFS_USER_ASSET_BUCKET: sandboxBucket,
          SEAWEEDFS_ENDPOINT_URL: 'https://s3.wispace.app',
          SEAWEEDFS_REGION: 'us-east-1',
          SEAWEEDFS_ACCESS_KEY_ID: 'fixture-access',
          SEAWEEDFS_SECRET_ACCESS_KEY: 'fixture-secret',
          CLI_EXPECTED_BUCKET: sandboxBucket,
          EMAIL_OUTBOX_CURRENT_KEY_ID: 'current',
          EMAIL_OUTBOX_KEYS: JSON.stringify({
            current: Buffer.alloc(32, 3).toString('base64'),
          }),
        },
        stdio: ['pipe', 'pipe', 'pipe'],
      },
    );
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const timeout = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, 20_000);
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
      stderr += chunk;
    });
    child.once('error', reject);
    child.once('close', (code) => {
      clearTimeout(timeout);
      if (timedOut) {
        reject(new Error('restore:reapply CLI child exceeded 20 seconds'));
        return;
      }
      resolve({ status: code ?? 1, stdout, stderr });
    });
    child.stdin.end(payload);
  });
}

function baseArgs(): string[] {
  return [
    '--target',
    'sandbox',
    '--actor',
    actorName,
    '--since',
    RESTORE_POINT.toISOString(),
  ];
}

function journalLine(
  act: string,
  state: Record<string, unknown>,
  userAccountId = actorId,
): string {
  return JSON.stringify({
    database: 'aihub_sandbox',
    id: `sj_${ulid()}`,
    act,
    organization_id: null,
    user_account_id: userAccountId,
    recorded_at: RESTORE_POINT.toISOString().replace(/\.\d{3}Z$/, '.000001Z'),
    state,
  });
}

beforeAll(async () => {
  sandbox = await createOwnedSandboxDatabase('restore:reapply CLI spec');
  markerDirectory = mkdtempSync(join(tmpdir(), 'security-journal-cli-'));
  markerPath = join(markerDirectory, 'fence');
  writeFileSync(
    markerPath,
    `restore_point=${RESTORE_POINT.toISOString()}\nfence_time=${new Date().toISOString()}\n`,
  );
});

afterAll(async () => {
  if (sandbox !== undefined) await sandbox.close();
  if (markerDirectory !== undefined)
    rmSync(markerDirectory, { recursive: true, force: true });
});

beforeEach(async () => {
  if (sandbox === undefined)
    throw new Error('the sandbox database is unavailable');
  await sandbox.pool.query('DELETE FROM security_journal');
  actorId = `usr_${ulid()}`;
  actorName = `rcli_${ulid().slice(0, 12).toLowerCase()}`;
  await sandbox.pool.query(
    `INSERT INTO user_accounts (id, username, status, created_at, updated_at)
     VALUES ($1, $2, 'active', clock_timestamp(), clock_timestamp())`,
    [actorId, actorName],
  );
});

describe('restore:reapply CLI wiring', () => {
  it('accepts allowed empty input in preview and apply, but rejects it by default', async () => {
    const refused = await cli(baseArgs(), ''); // real-timer-ok: bounded child process.
    expect(refused.status).not.toBe(0);

    for (const extra of [[], ['--apply', 'true']]) {
      const result = await // real-timer-ok: bounded child process.
      cli([...baseArgs(), '--allow-empty', 'true', ...extra], '');
      expect(result.status).toBe(0);
      expect(result.stdout).toContain('"event":"security_journal_reapply"');
    }
  });

  it('applies user.disabled, then closes and erases a User Account in Sandbox', async () => {
    if (sandbox === undefined)
      throw new Error('the sandbox database is unavailable');
    const disabled = journalLine('user.disabled', {});
    const disabledId = (JSON.parse(disabled) as { id: string }).id;
    const result = await // real-timer-ok: bounded child process.
    cli([...baseArgs(), '--apply', 'true'], disabled);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('"applied":1');
    const account = await sandbox.pool.query<{ status: string }>(
      'SELECT status FROM user_accounts WHERE id = $1',
      [actorId],
    );
    expect(account.rows[0]?.status).toBe('disabled');
    const marker = await sandbox.pool.query<{ id: string }>(
      'SELECT id FROM security_journal WHERE id = $1',
      [disabledId],
    );
    expect(marker.rows).toHaveLength(1);

    const closedUserId = `usr_${ulid()}`;
    actorId = `usr_${ulid()}`;
    actorName = `rcli_${ulid().slice(0, 12).toLowerCase()}`;
    await sandbox.pool.query(
      `INSERT INTO user_accounts (id, username, status, created_at, updated_at)
       VALUES ($1, $2, 'active', clock_timestamp(), clock_timestamp())`,
      [actorId, actorName],
    );
    await sandbox.pool.query(
      `INSERT INTO user_accounts (id, username, status, created_at, updated_at)
       VALUES ($1, $2, 'active', clock_timestamp(), clock_timestamp())`,
      [closedUserId, `closed_${ulid().slice(0, 12).toLowerCase()}`],
    );
    await sandbox.pool.query(
      `INSERT INTO auth_identities (id, user_account_id, provider, canonical_email, password_hash, created_at, updated_at)
       VALUES ($1, $2, 'password', $3, $4, clock_timestamp(), clock_timestamp())`,
      [
        `auth_${ulid()}`,
        closedUserId,
        `${ulid().toLowerCase()}@example.test`,
        ARGON2ID_DUMMY_HASH,
      ],
    );
    const closed = await // real-timer-ok: bounded child process.
    cli(
      [...baseArgs(), '--apply', 'true'],
      journalLine('user.closed', { reason: 'operator_decision' }, closedUserId),
    );
    expect(closed.status).toBe(0);
    expect(closed.stdout).toContain('"applied":1');
    const closedAccount = await sandbox.pool.query<{
      status: string;
      username: string;
    }>('SELECT status, username FROM user_accounts WHERE id = $1', [
      closedUserId,
    ]);
    expect(closedAccount.rows[0]?.status).toBe('closed');
    expect(closedAccount.rows[0]?.username).toMatch(/^closed~[a-z2-7]{24}$/);
    const identity = await sandbox.pool.query(
      'SELECT id FROM auth_identities WHERE user_account_id = $1',
      [closedUserId],
    );
    expect(identity.rows).toHaveLength(0);
  });

  it('refuses Organization entries in a Sandbox stream and a Production target', async () => {
    if (sandbox === undefined)
      throw new Error('the sandbox database is unavailable');
    const org = JSON.stringify({
      database: 'aihub_sandbox',
      id: `sj_${ulid()}`,
      act: 'organization.suspended',
      organization_id: 'org_cli_sandbox_refusal',
      user_account_id: null,
      recorded_at: RESTORE_POINT.toISOString().replace(/\.\d{3}Z$/, '.000001Z'),
      state: {},
    });
    const refusedAct = await // real-timer-ok: bounded child process.
    cli(baseArgs(), org);
    expect(refusedAct.status).not.toBe(0);
    expect(refusedAct.stderr).toContain('sandbox_organization_act');
    const refusedTarget = await // real-timer-ok: bounded child process.
    cli(
      [...baseArgs().slice(0, 1), 'production', ...baseArgs().slice(2)],
      '{malformed stdin',
    );
    expect(refusedTarget.status).not.toBe(0);
    expect(refusedTarget.stderr).toContain('database target is sandbox');
    const journal = await sandbox.pool.query<{ count: string }>(
      'SELECT count(*)::text AS count FROM security_journal',
    );
    expect(journal.rows[0]?.count).toBe('0');
  });

  it('rejects an unknown option before reading the payload', async () => {
    const result = await // real-timer-ok: bounded child process.
    cli([...baseArgs(), '--unknown-option', 'true'], '{malformed stdin');
    expect(result.status).toBe(2);
    expect(result.stderr).toContain('Invalid CLI arguments');
  });
});
