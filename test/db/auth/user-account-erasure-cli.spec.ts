import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createEmailPayloadCipher } from '@/modules/auth/email-delivery/infrastructure/payload-cipher/email-payload-cipher';
import { ARGON2ID_DUMMY_HASH } from '@/modules/auth/local-credentials/application/argon2id-parameters';
import { createOperatorEmailOutbox } from '@/modules/auth/public/email-outbox';
import { PostgresUserAccountClosureRepository } from '@/modules/auth/shared/infrastructure/postgres-user-account-closure.repository';
import { avatarObjectKey } from '@/modules/avatar/domain/avatar';
import { releaseClosingAccountMemberships } from '@/modules/identity/membership/infrastructure/postgres-account-closure-memberships';
import type { Pool } from 'pg';
import { ulid } from 'ulid';
import {
  createSandboxTestPool,
  createTestPool,
  resetIdentityTables,
  sandboxTestDatabaseUrl,
  testDatabaseUrl,
} from '../shared/database';
import {
  type PostgresAuthClient,
  createPostgresAuthClient,
} from './postgres-auth.client';

const OLD_KEY = Buffer.alloc(32, 2).toString('base64');
const CURRENT_KEY = Buffer.alloc(32, 3).toString('base64');
const secrets = { currentKeyId: 'current', keys: { current: CURRENT_KEY } };
const EMAIL = 'erasure-cli@example.test';
const preload = `import { createRequire } from 'node:module';
const { S3Client } = createRequire(process.cwd() + '/package.json')('@aws-sdk/client-s3');
let deleted = false;
S3Client.prototype.send = async function(command) {
  if (command.input.Bucket !== process.env.CLI_EXPECTED_BUCKET) throw new Error('wrong Avatar bucket');
  const name = command.constructor.name;
  console.log('s3 ' + name + ' bucket=' + command.input.Bucket);
  if (name === 'ListObjectsV2Command') return { Contents: [], IsTruncated: false };
  if (name === 'DeleteObjectCommand') { deleted = true; return {}; }
  if (name === 'HeadObjectCommand' && !deleted) return { ContentLength: 100, ContentType: 'image/png' };
  if (name === 'HeadObjectCommand') throw Object.assign(new Error('absent'), { name: 'NotFound' });
  throw new Error('unexpected S3 operation');
};`;

let production: PostgresAuthClient;
let sandbox: PostgresAuthClient;
let pools: Pool[];

beforeAll(() => {
  production = createPostgresAuthClient(testDatabaseUrl());
  sandbox = createPostgresAuthClient(sandboxTestDatabaseUrl());
  pools = [createTestPool(), createSandboxTestPool()];
});

afterAll(async () => {
  await Promise.all([
    production.close(),
    sandbox.close(),
    ...pools.map((pool) => pool.end()),
  ]);
});

beforeEach(async () => {
  for (const pool of pools) await resetIdentityTables(pool);
});

async function seed(
  client: PostgresAuthClient,
  accountId: string,
  assetId: string,
) {
  const now = new Date();
  await client.userAccount.create({
    data: {
      id: accountId,
      username: 'erasure_cli',
      status: 'active',
      createdAt: now,
      updatedAt: now,
      authIdentities: {
        create: {
          id: `auth_${ulid()}`,
          provider: 'password',
          canonicalEmail: EMAIL,
          passwordHash: ARGON2ID_DUMMY_HASH,
          createdAt: now,
          updatedAt: now,
        },
      },
    },
  });
  await client.userAvatar.create({
    data: {
      id: assetId,
      userAccountId: accountId,
      objectKey: avatarObjectKey(accountId, assetId),
      contentType: 'image/png',
      byteSize: 100,
      acceptedAt: now,
    },
  });
  const deliveryId = `edr_${ulid()}`;
  await client.emailDeliveryRequest.create({
    data: {
      id: deliveryId,
      kind: 'password_changed_notification',
      payloadCiphertext: createEmailPayloadCipher({
        currentKeyId: 'old',
        keys: { old: OLD_KEY },
      }).encrypt(JSON.stringify({ email: EMAIL }), {
        id: deliveryId,
        kind: 'password_changed_notification',
      }),
      createdAt: now,
    },
  });
  return deliveryId;
}

async function runCli(
  scope: 'production' | 'sandbox',
  accountId: string,
  recovered = false,
  dryRun = false,
) {
  const bucket =
    scope === 'sandbox' ? 'aihub-sandbox-user-assets' : 'aihub-user-assets';
  return new Promise<{ status: number; stdout: string; stderr: string }>(
    (resolve) => {
      execFile(
        'node',
        [
          `--import=data:text/javascript,${encodeURIComponent(preload)}`,
          'scripts/cli/cli.mjs',
          'user:erase',
          '--user',
          accountId,
          '--reviewed',
          'true',
          '--dry-run',
          String(dryRun),
        ],
        {
          env: {
            ...process.env,
            DATABASE_URL:
              scope === 'sandbox'
                ? sandboxTestDatabaseUrl()
                : testDatabaseUrl(),
            CONTROL_PLANE_DATABASE_URL:
              scope === 'sandbox'
                ? testDatabaseUrl()
                : sandboxTestDatabaseUrl(),
            AIHUB_RUNTIME_DATABASE_SCOPE: ` ${scope} `,
            AIHUB_RUNTIME_CONNECTION_SECRETS_FILE: '',
            AIHUB_RUNTIME_SECRET_SOURCE: 'env',
            SEAWEEDFS_USER_ASSET_BUCKET: bucket,
            SEAWEEDFS_ENDPOINT_URL: 'https://s3.wispace.app',
            SEAWEEDFS_REGION: 'us-east-1',
            SEAWEEDFS_ACCESS_KEY_ID: 'fixture-access',
            SEAWEEDFS_SECRET_ACCESS_KEY: 'fixture-secret',
            CLI_EXPECTED_BUCKET: bucket,
            EMAIL_OUTBOX_CURRENT_KEY_ID: 'current',
            EMAIL_OUTBOX_KEYS: JSON.stringify({
              current: CURRENT_KEY,
              ...(recovered ? { old: OLD_KEY } : {}),
            }),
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
    },
  );
}

it.each(['sandbox', 'production'] as const)(
  'resumes committed %s closure through the CLI after a missing outbox key is restored',
  async (scope) => {
    const client = scope === 'sandbox' ? sandbox : production;
    const other = scope === 'sandbox' ? production : sandbox;
    const accountId = `usr_${ulid()}`;
    const assetId = `ava_${ulid()}`;
    const deliveryId = await seed(client, accountId, assetId);
    const otherDeliveryId = await seed(other, accountId, assetId);
    const otherAccount = await other.userAccount.findUniqueOrThrow({
      where: { id: accountId },
    });
    const otherDelivery = await other.emailDeliveryRequest.findUniqueOrThrow({
      where: { id: otherDeliveryId },
    });
    const now = new Date();
    const sessionId = `wbs_${ulid()}`;
    const proofKeyJkt = 'a'.repeat(43);
    await client.webSession.create({
      data: {
        id: sessionId,
        userAccountId: accountId,
        proofKeyJkt,
        tokenHash: randomBytes(32).toString('hex'),
        createdAt: now,
        expiresAt: new Date(now.getTime() + 60_000),
        lastRenewedAt: now,
      },
    });
    const requestId = `req_${ulid()}`;
    const closure = new PostgresUserAccountClosureRepository(
      client,
      releaseClosingAccountMemberships,
    );
    await expect(
      closure.closeOwnAccount(
        {
          userId: accountId,
          sessionId,
          proofKeyJkt,
          passwordHash: ARGON2ID_DUMMY_HASH,
          requestId,
          now: () => now,
        },
        createOperatorEmailOutbox(client, secrets),
      ),
    ).resolves.toEqual({ kind: 'closed' });
    const audit = await client.userAccountStatusAudit.findFirstOrThrow({
      where: { requestId, action: 'user_account.closed' },
    });
    expect(audit.userAccountId).toBe(accountId);

    const preview = await runCli(scope, accountId, false, true);
    expect(preview.status).toBe(0);
    expect(preview.stdout).toBe('');
    expect(preview.stderr).toContain(`"runtime_scope":"${scope}"`);
    const incomplete = await runCli(scope, accountId);
    expect(incomplete.status).toBe(1);
    expect(incomplete.stdout).toContain('email_delivery_requests: failed');
    expect(incomplete.stdout).toContain('avatar: erased');
    await expect(
      client.userAccount.findUniqueOrThrow({ where: { id: accountId } }),
    ).resolves.toMatchObject({ status: 'closed', username: 'erasure_cli' });
    await expect(
      client.authIdentity.count({ where: { userAccountId: accountId } }),
    ).resolves.toBe(1);
    await expect(
      client.userAvatar.count({ where: { userAccountId: accountId } }),
    ).resolves.toBe(0);

    const complete = await runCli(scope, accountId, true);
    expect(complete.status).toBe(0);
    expect(complete.stdout).toContain('avatar: already absent');
    expect(complete.stdout).toContain('email_delivery_requests: erased');
    await expect(
      client.emailDeliveryRequest.findUniqueOrThrow({
        where: { id: deliveryId },
      }),
    ).resolves.toMatchObject({ status: 'cancelled', payloadCiphertext: null });
    const erasedAccount = await client.userAccount.findUniqueOrThrow({
      where: { id: accountId },
    });
    expect(erasedAccount.status).toBe('closed');
    expect(erasedAccount.username).toMatch(/^closed~/);
    const repeated = await runCli(scope, accountId, true);
    expect(repeated.status).toBe(0);
    expect(repeated.stdout).toContain('user_accounts: already absent');
    expect(repeated.stdout).not.toContain('DeleteObjectCommand');
    await expect(
      other.userAccount.findUniqueOrThrow({ where: { id: accountId } }),
    ).resolves.toEqual(otherAccount);
    await expect(
      other.emailDeliveryRequest.findUniqueOrThrow({
        where: { id: otherDeliveryId },
      }),
    ).resolves.toEqual(otherDelivery);
    await expect(
      other.userAvatar.count({ where: { userAccountId: accountId } }),
    ).resolves.toBe(1);
  },
);

it('closes and erases through the CLI against a named test database', async () => {
  const accountId = `usr_${ulid()}`;
  const assetId = `ava_${ulid()}`;
  await seed(production, accountId, assetId);
  const now = new Date();
  await production.userAccount.create({
    data: {
      id: `usr_${ulid()}`,
      username: 'erasure_operator',
      status: 'active',
      createdAt: now,
      updatedAt: now,
    },
  });
  const result = await new Promise<{
    status: number;
    stdout: string;
    stderr: string;
  }>((resolve) => {
    execFile(
      'node',
      [
        `--import=data:text/javascript,${encodeURIComponent(preload)}`,
        'scripts/cli/cli.mjs',
        'user:close',
        '--user',
        'erasure_cli',
        '--actor',
        'erasure_operator',
        '--reason',
        'operator_decision',
      ],
      {
        env: {
          ...process.env,
          DATABASE_URL: testDatabaseUrl(),
          CONTROL_PLANE_DATABASE_URL: testDatabaseUrl(),
          AIHUB_RUNTIME_DATABASE_SCOPE: ' production ',
          AIHUB_RUNTIME_CONNECTION_SECRETS_FILE: '',
          AIHUB_RUNTIME_SECRET_SOURCE: 'env',
          SEAWEEDFS_USER_ASSET_BUCKET: 'aihub-user-assets',
          SEAWEEDFS_ENDPOINT_URL: 'https://s3.wispace.app',
          SEAWEEDFS_REGION: 'us-east-1',
          SEAWEEDFS_ACCESS_KEY_ID: 'fixture-access',
          SEAWEEDFS_SECRET_ACCESS_KEY: 'fixture-secret',
          CLI_EXPECTED_BUCKET: 'aihub-user-assets',
          EMAIL_OUTBOX_CURRENT_KEY_ID: 'current',
          EMAIL_OUTBOX_KEYS: JSON.stringify({
            current: CURRENT_KEY,
            old: OLD_KEY,
          }),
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
  expect(result.status).toBe(0);
  expect(result.stdout).toContain('email_delivery_requests: erased');
  expect(result.stdout).toContain('avatar: erased');
  const erasedAccount = await production.userAccount.findUniqueOrThrow({
    where: { id: accountId },
  });
  expect(erasedAccount.status).toBe('closed');
  expect(erasedAccount.username).toMatch(/^closed~/);
  await expect(
    production.authIdentity.count({ where: { userAccountId: accountId } }),
  ).resolves.toBe(0);
  await expect(
    production.userAvatar.count({ where: { userAccountId: accountId } }),
  ).resolves.toBe(0);
});
