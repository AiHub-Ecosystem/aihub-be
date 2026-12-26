import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from 'pg';
import { ulid } from 'ulid';

import { runSecurityJournalReapplyCommand } from '@/cli/commands/restore/security-journal-reapply';
import { Argon2PasswordHasher } from '@/modules/auth/local-credentials/infrastructure/argon2-password.hasher';
import {
  createUserAccountErasure,
  createUserAccountErasureStatusReader,
} from '@/modules/auth/public/user-account-status';
import { redactAccountAudit } from '@/modules/identity/audit/infrastructure/postgres-account-audit-redaction';
import {
  eraseAccountInvitations,
  findInvitationCredentials,
  lockInvitationRecipient,
} from '@/modules/identity/invitations/infrastructure/postgres-invitation-erasure';
import {
  adminDatabaseUrl,
  createTestPool,
  testDatabaseUrlAsRole,
} from '../../shared/database';
import { createFixturePrismaClient } from '../../shared/fixture-prisma-client';
import {
  dropTenantIsolationTestRoles,
  prepareTenantIsolationTestRoles,
} from '../../shared/tenant-isolation-test-roles';

const RESTORE_POINT = '2026-12-20T09:00:00.000Z';
const pool = createTestPool();
const runtime = createFixturePrismaClient(
  testDatabaseUrlAsRole('aihub_production_runtime'),
);
const hasher = new Argon2PasswordHasher();
const emailSecrets = {
  currentKeyId: 'test',
  keys: { test: randomBytes(32).toString('base64') },
};
let actorId = '';
let actorUsername = '';

function services(
  avatar: () => Promise<'erased' | 'already absent' | 'failed'>,
) {
  const repository = createUserAccountErasure(
    runtime,
    () => emailSecrets,
    {
      lockInvitationRecipient,
      findInvitationCredentials,
      redactAccountAudit,
      eraseAccountInvitations,
    },
    avatar,
  );
  return {
    repository,
    statusReader: createUserAccountErasureStatusReader(runtime),
    closeStorage: async () => undefined,
  };
}

async function run(
  payload: string,
  apply: boolean,
  output: string[],
  erasure = services(async () => 'already absent'),
  erasureFactory?: (input: {
    readonly client: typeof runtime;
    readonly databaseUrl: string;
    readonly runtimeScope: 'production' | 'sandbox';
  }) => Promise<typeof erasure>,
) {
  const directory = mkdtempSync(join(tmpdir(), 'journal-closure-'));
  const fence = join(directory, 'fence');
  writeFileSync(
    fence,
    `restore_point=${RESTORE_POINT}\nfence_time=2026-12-20T09:10:00.000Z\n`,
  );
  try {
    return await runSecurityJournalReapplyCommand({
      databaseUrl: testDatabaseUrlAsRole('aihub_production_runtime'),
      database: 'aihub',
      actor: actorUsername,
      since: RESTORE_POINT,
      apply,
      allowEmpty: false,
      payload,
      client: runtime,
      erasureFactory: erasureFactory ?? (async () => erasure),
      env: { AIHUB_RESTORE_FENCE_MARKER: fence },
      emit: (line) => output.push(line),
    });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

function closedEntry(userAccountId: string, microsecond = '000001'): string {
  return JSON.stringify({
    database: 'aihub',
    id: `sj_${ulid()}`,
    act: 'user.closed',
    organization_id: null,
    user_account_id: userAccountId,
    recorded_at: `2026-12-20T09:00:00.${microsecond}Z`,
    state: { reason: 'operator_decision' },
  });
}

function erasureEntry(userAccountId: string, microsecond = '000002'): string {
  return JSON.stringify({
    database: 'aihub',
    id: `sj_${ulid()}`,
    act: 'user.erasure_started',
    organization_id: null,
    user_account_id: userAccountId,
    recorded_at: `2026-12-20T09:00:00.${microsecond}Z`,
    state: {},
  });
}

async function account(status = 'active'): Promise<{
  id: string;
  username: string;
  email: string;
  password: string;
}> {
  const id = `usr_${ulid()}`;
  const username = `closure_${ulid().slice(0, 12).toLowerCase()}`;
  const email = `${ulid().toLowerCase()}@example.test`;
  const password = `secret-${ulid()}`;
  const passwordHash = await hasher.hash(password);
  await pool.query(
    `INSERT INTO user_accounts (id, username, status, created_at, updated_at)
     VALUES ($1, $2, $3, now(), now())`,
    [id, username, status],
  );
  await pool.query(
    `INSERT INTO auth_identities (id, user_account_id, provider, canonical_email, password_hash, created_at, updated_at)
     VALUES ($1, $2, 'password', $3, $4, now(), now())`,
    [`auth_${ulid()}`, id, email, passwordHash],
  );
  return { id, username, email, password };
}

async function snapshotAccount(userAccountId: string) {
  const statements = [
    `SELECT id, username, status FROM user_accounts WHERE id = $1`,
    `SELECT id, provider, canonical_email, password_hash FROM auth_identities WHERE user_account_id = $1 ORDER BY id`,
    `SELECT organization_id, role, status FROM organization_members WHERE user_account_id = $1 ORDER BY organization_id`,
    `SELECT factor_id, status FROM user_mfa_factors WHERE user_account_id = $1 ORDER BY factor_id`,
    `SELECT code_hash, consumed_at FROM user_mfa_recovery_codes WHERE user_account_id = $1 ORDER BY code_hash`,
    `SELECT id, revoked_at FROM web_sessions WHERE user_account_id = $1 ORDER BY id`,
    `SELECT id, revoked_at FROM refresh_tokens WHERE user_account_id = $1 ORDER BY id`,
    `SELECT id, consumed_at FROM email_verification_tokens WHERE user_account_id = $1 ORDER BY id`,
    `SELECT id, consumed_at FROM password_reset_tokens WHERE user_account_id = $1 ORDER BY id`,
    `SELECT action, reason FROM user_account_status_audits WHERE user_account_id = $1 ORDER BY id`,
    `SELECT operation_id, status FROM user_account_erasure_workflows WHERE user_account_id = $1 ORDER BY operation_id`,
    `SELECT operation_id, step_name, status FROM user_account_erasure_steps WHERE operation_id IN (SELECT operation_id FROM user_account_erasure_workflows WHERE user_account_id = $1) ORDER BY operation_id, step_name`,
    `SELECT id, act, shipped_at FROM security_journal WHERE user_account_id = $1 ORDER BY id`,
  ];
  return await Promise.all(
    statements.map(
      async (statement) =>
        (await pool.query<Record<string, unknown>>(statement, [userAccountId]))
          .rows,
    ),
  );
}

async function expectUnresolvedWithoutBlockingOtherAct(
  output: readonly string[],
  reason: string,
  targetId: string,
  otherId: string,
): Promise<void> {
  expect(output.join('\n')).toContain(`"reason":"${reason}"`);
  expect(output.join('\n')).toContain('"applied":1');
  await expect(
    pool.query('SELECT status FROM user_accounts WHERE id = $1', [targetId]),
  ).resolves.toMatchObject({ rows: [{ status: 'active' }] });
  await expect(
    pool.query('SELECT status FROM user_accounts WHERE id = $1', [otherId]),
  ).resolves.toMatchObject({ rows: [{ status: 'disabled' }] });
}

beforeAll(async () => {
  const admin = new Client({ connectionString: adminDatabaseUrl() });
  await admin.connect();
  try {
    await prepareTenantIsolationTestRoles(admin);
  } finally {
    await admin.end();
  }
  // Match ops/postgres/provision-roles.sql after its broad fixture grant.
  for (const sql of [
    'GRANT EXECUTE ON FUNCTION public.redact_account_audit_events(text[], text) TO aihub_production_runtime',
    'REVOKE UPDATE, DELETE, TRUNCATE ON public.organization_audit_events FROM aihub_production_runtime',
    'REVOKE SELECT, UPDATE, DELETE, TRUNCATE ON public.security_journal FROM aihub_production_runtime',
  ])
    await pool.query(sql);
});

beforeEach(async () => {
  await pool.query('DELETE FROM security_journal');
  actorId = `usr_${ulid()}`;
  actorUsername = `journal_${ulid().slice(0, 10).toLowerCase()}`;
  await runtime.userAccount.create({
    data: {
      id: actorId,
      username: actorUsername,
      status: 'active',
      createdAt: new Date(),
      updatedAt: new Date(),
    },
  });
});

afterAll(async () => {
  await runtime.close();
  await pool.end();
  const admin = new Client({ connectionString: adminDatabaseUrl() });
  await admin.connect();
  try {
    await dropTenantIsolationTestRoles(admin);
  } finally {
    await admin.end();
  }
});

it('previews without mutation, then closes and erases a member and holds the second run', async () => {
  const target = await account();
  const other = await account();
  const organizationId = `org_${ulid().toLowerCase()}`;
  const otherOrganizationId = `org_${ulid().toLowerCase()}`;
  await pool.query(
    `INSERT INTO organizations (id, name, status, entitlements, rate_limit_rpm, max_concurrent, monthly_request_quota, hard_stop_on_quota, created_at, updated_at)
     VALUES ($1, 'Private Organization Name', 'active', ARRAY[]::text[], 60, 5, 100, false, now(), now())`,
    [organizationId],
  );
  await pool.query(
    `INSERT INTO organization_members (organization_id, user_account_id, role, status)
     VALUES ($1, $2, 'member', 'active')`,
    [organizationId, target.id],
  );
  const digest = () => randomBytes(32).toString('hex');
  await pool.query(
    `INSERT INTO user_mfa_factors (factor_id, user_account_id, secret_key_id, secret_ciphertext, status, created_at, updated_at)
     VALUES ($1, $2, 'test-key', 'ciphertext', 'enabled', now(), now())`,
    [`mfa_${ulid()}`, target.id],
  );
  await pool.query(
    `INSERT INTO user_mfa_recovery_codes (user_account_id, code_hash, created_at, consumed_at)
     VALUES ($1, $2, now(), NULL)`,
    [target.id, digest()],
  );
  await pool.query(
    `INSERT INTO web_sessions (id, user_account_id, token_hash, created_at, expires_at, last_renewed_at)
     VALUES ($1, $2, $3, now(), now() + interval '1 day', now())`,
    [`wbs_${ulid()}`, target.id, digest()],
  );
  await pool.query(
    `INSERT INTO refresh_tokens (id, family_id, user_account_id, token_hash, issued_at, expires_at)
     VALUES ($1, $2, $3, $4, now(), now() + interval '1 day')`,
    [`rft_${ulid()}`, `rfs_${ulid()}`, target.id, digest()],
  );
  await pool.query(
    `INSERT INTO email_verification_tokens (id, user_account_id, token_hash, expires_at, created_at)
     VALUES ($1, $2, $3, now() + interval '1 day', now())`,
    [`evt_${ulid()}`, target.id, digest()],
  );
  await pool.query(
    `INSERT INTO password_reset_tokens (id, user_account_id, token_hash, expires_at, created_at)
     VALUES ($1, $2, $3, now() + interval '1 day', now())`,
    [`prt_${ulid()}`, target.id, digest()],
  );
  await pool.query(
    `INSERT INTO organizations (id, name, status, entitlements, rate_limit_rpm, max_concurrent, monthly_request_quota, hard_stop_on_quota, created_at, updated_at)
     VALUES ($1, 'Unchanged Organization', 'active', ARRAY[]::text[], 60, 5, 100, false, now(), now())`,
    [otherOrganizationId],
  );
  await pool.query(
    `INSERT INTO organization_members (organization_id, user_account_id, role, status)
     VALUES ($1, $2, 'member', 'active')`,
    [otherOrganizationId, other.id],
  );
  const otherBefore = await snapshotAccount(other.id);
  const targetBefore = await snapshotAccount(target.id);
  const payload = `${closedEntry(target.id)}\n${erasureEntry(target.id)}`;
  const before = await pool.query(
    `SELECT (SELECT status FROM user_accounts WHERE id = $1) AS status,
       (SELECT count(*) FROM auth_identities WHERE user_account_id = $1) AS identities,
       (SELECT status FROM organization_members WHERE user_account_id = $1) AS membership,
       (SELECT count(*) FROM user_account_erasure_workflows WHERE user_account_id = $1) AS workflows`,
    [target.id],
  );
  const preview: string[] = [];
  await run(payload, false, preview);
  expect(preview.join('\n')).toContain('"would_apply":2');
  await expect(
    pool.query(
      `SELECT (SELECT status FROM user_accounts WHERE id = $1) AS status,
         (SELECT count(*) FROM auth_identities WHERE user_account_id = $1) AS identities,
         (SELECT status FROM organization_members WHERE user_account_id = $1) AS membership,
         (SELECT count(*) FROM user_account_erasure_workflows WHERE user_account_id = $1) AS workflows`,
      [target.id],
    ),
  ).resolves.toEqual(before);
  await expect(snapshotAccount(target.id)).resolves.toEqual(targetBefore);

  const apply: string[] = [];
  await run(payload, true, apply);
  expect(apply.at(-1)).toContain('"applied":1');
  expect(apply.at(-1)).toContain('"already_satisfied":1');
  const remaining = await pool.query<{ count: string }>(
    `SELECT count(*)::text AS count FROM auth_identities WHERE user_account_id = $1`,
    [target.id],
  );
  expect(remaining.rows[0]?.count).toBe('0');
  const closed = await pool.query<{ status: string; username: string }>(
    'SELECT status, username FROM user_accounts WHERE id = $1',
    [target.id],
  );
  expect(closed.rows).toHaveLength(1);
  expect(closed.rows[0]?.status).toBe('closed');
  expect(closed.rows[0]?.username).toMatch(/^closed~[a-z2-7]{24}$/);
  await expect(
    pool.query(
      `SELECT status FROM organization_members WHERE organization_id = $1 AND user_account_id = $2`,
      [organizationId, target.id],
    ),
  ).resolves.toMatchObject({ rows: [{ status: 'disabled' }] });
  await expect(
    pool.query(
      'SELECT status FROM user_account_erasure_workflows WHERE user_account_id = $1',
      [target.id],
    ),
  ).resolves.toMatchObject({ rows: [{ status: 'completed' }] });
  for (const table of [
    'user_mfa_factors',
    'user_mfa_recovery_codes',
    'web_sessions',
    'refresh_tokens',
    'email_verification_tokens',
    'password_reset_tokens',
  ])
    await expect(
      pool.query(
        `SELECT count(*)::text AS count FROM ${table} WHERE user_account_id = $1`,
        [target.id],
      ),
    ).resolves.toMatchObject({ rows: [{ count: '0' }] });

  const snapshot = await snapshotAccount(target.id);
  const again: string[] = [];
  await run(payload, true, again);
  await expect(snapshotAccount(target.id)).resolves.toEqual(snapshot);
  expect(again.at(-1)).toContain('"held":2');
  const outputText = `${preview.join('\n')}\n${apply.join('\n')}`;
  expect(outputText).not.toContain(target.email);
  expect(outputText).not.toContain(target.username);
  expect(outputText).not.toContain(other.email);
  expect(outputText).not.toContain(other.username);
  expect(outputText).not.toContain('Private Organization Name');
  expect(outputText).not.toContain('Unchanged Organization');
  await expect(snapshotAccount(other.id)).resolves.toEqual(otherBefore);
});

it('keeps an active account untouched for user.erasure_started', async () => {
  const target = await account();
  const output: string[] = [];
  await expect(run(erasureEntry(target.id), true, output)).rejects.toThrow(
    '1 unresolved',
  );
  expect(output.join('\n')).toContain('"reason":"not_closed"');
  await expect(
    pool.query('SELECT status FROM user_accounts WHERE id = $1', [target.id]),
  ).resolves.toMatchObject({ rows: [{ status: 'active' }] });
});

it('continues after an Avatar failure and retries the committed closure without a marker', async () => {
  const target = await account();
  const other = await account();
  const closed = closedEntry(target.id, '000001');
  const disabled = JSON.stringify({
    database: 'aihub',
    id: `sj_${ulid()}`,
    act: 'user.disabled',
    organization_id: null,
    user_account_id: other.id,
    recorded_at: '2026-12-20T09:00:00.000002Z',
    state: {},
  });
  const failed: string[] = [];
  await expect(
    run(
      `${closed}\n${disabled}`,
      true,
      failed,
      services(async () => 'failed'),
    ),
  ).rejects.toThrow('1 unresolved');
  expect(failed.join('\n')).toContain('"reason":"erasure_incomplete"');
  expect(failed.join('\n')).toContain('"applied":1');
  const record = JSON.parse(closed) as { id: string };
  await expect(
    pool.query('SELECT id FROM security_journal WHERE id = $1', [record.id]),
  ).resolves.toMatchObject({ rows: [] });
  await expect(
    pool.query('SELECT status FROM user_accounts WHERE id = $1', [target.id]),
  ).resolves.toMatchObject({ rows: [{ status: 'closed' }] });
  await expect(
    pool.query('SELECT status FROM user_accounts WHERE id = $1', [other.id]),
  ).resolves.toMatchObject({ rows: [{ status: 'disabled' }] });

  const retried: string[] = [];
  await run(
    closed,
    true,
    retried,
    services(async () => 'already absent'),
  );
  expect(retried.at(-1)).toContain('"applied":1');
  await expect(
    pool.query('SELECT id FROM security_journal WHERE id = $1', [record.id]),
  ).resolves.toMatchObject({ rows: [{ id: record.id }] });
  const audit = await pool.query<{ action: string; reason: string }>(
    'SELECT action, reason FROM user_account_status_audits WHERE user_account_id = $1',
    [target.id],
  );
  expect(audit.rows).toContainEqual(
    expect.objectContaining({
      action: 'user_account.closed',
      reason: 'operator_decision',
    }),
  );
});

it('refuses sole-owner closure without leaking Organization names', async () => {
  const target = await account();
  const organizationId = `org_${ulid().toLowerCase()}`;
  const secondOrganizationId = `org_${ulid().toLowerCase()}`;
  const organizationName = `Secret ${ulid()}`;
  await pool.query(
    `INSERT INTO organizations (id, name, status, entitlements, rate_limit_rpm, max_concurrent, monthly_request_quota, hard_stop_on_quota, created_at, updated_at)
     VALUES ($1, $2, 'active', ARRAY[]::text[], 60, 5, 100, false, now(), now())`,
    [organizationId, organizationName],
  );
  await pool.query(
    `INSERT INTO organizations (id, name, status, entitlements, rate_limit_rpm, max_concurrent, monthly_request_quota, hard_stop_on_quota, created_at, updated_at)
     VALUES ($1, 'Second secret Organization', 'active', ARRAY[]::text[], 60, 5, 100, false, now(), now())`,
    [secondOrganizationId],
  );
  await pool.query(
    `INSERT INTO organization_members (organization_id, user_account_id, role, status)
     VALUES ($1, $2, 'owner', 'active')`,
    [secondOrganizationId, target.id],
  );
  await pool.query(
    `INSERT INTO organization_members (organization_id, user_account_id, role, status)
     VALUES ($1, $2, 'owner', 'active')`,
    [organizationId, target.id],
  );
  const line = closedEntry(target.id);
  const record = JSON.parse(line) as { id: string };
  const output: string[] = [];
  await expect(run(line, true, output)).rejects.toThrow('1 unresolved');
  expect(output.join('\n')).toContain('"reason":"sole_owner"');
  const contactsLine = output.find((line) =>
    line.includes('security_journal_contacts'),
  );
  expect(contactsLine).toContain(organizationId);
  expect(contactsLine).toContain(secondOrganizationId);
  expect(output.join('\n')).not.toContain(organizationName);
  await expect(
    pool.query('SELECT status FROM user_accounts WHERE id = $1', [target.id]),
  ).resolves.toMatchObject({ rows: [{ status: 'active' }] });
  await expect(
    pool.query('SELECT id FROM security_journal WHERE id = $1', [record.id]),
  ).resolves.toMatchObject({ rows: [] });

  const replacement = await account();
  const transfer = JSON.stringify({
    database: 'aihub',
    id: `sj_${ulid()}`,
    act: 'membership.ownership_transferred',
    organization_id: organizationId,
    user_account_id: null,
    recorded_at: '2026-12-20T09:00:00.000000Z',
    state: { previousOwnerId: target.id, newOwnerId: replacement.id },
  });
  const preview: string[] = [];
  await expect(
    run(`${transfer}\n${closedEntry(target.id, '000002')}`, false, preview),
  ).rejects.toThrow('1 unresolved');
  expect(preview.join('\n')).toContain('"reason":"sole_owner"');
});

it('does not close the operator account', async () => {
  const other = await account();
  const disabled = JSON.stringify({
    database: 'aihub',
    id: `sj_${ulid()}`,
    act: 'user.disabled',
    organization_id: null,
    user_account_id: other.id,
    recorded_at: '2026-12-20T09:00:00.000003Z',
    state: {},
  });
  const output: string[] = [];
  await expect(
    run(`${closedEntry(actorId, '000001')}\n${disabled}`, true, output),
  ).rejects.toThrow('1 unresolved');
  await expectUnresolvedWithoutBlockingOtherAct(
    output,
    'actor_is_target',
    actorId,
    other.id,
  );
  await expect(
    pool.query('SELECT id FROM security_journal WHERE user_account_id = $1', [
      actorId,
    ]),
  ).resolves.toMatchObject({ rows: [] });
});

it('reports actor_invalid when an earlier entry disables the operator', async () => {
  const target = await account();
  const disabled = JSON.stringify({
    database: 'aihub',
    id: `sj_${ulid()}`,
    act: 'user.disabled',
    organization_id: null,
    user_account_id: actorId,
    recorded_at: '2026-12-20T09:00:00.000001Z',
    state: {},
  });
  const output: string[] = [];
  await expect(
    run(`${disabled}\n${closedEntry(target.id, '000002')}`, true, output),
  ).rejects.toThrow('1 unresolved');
  expect(output.join('\n')).toContain('"reason":"actor_invalid"');
  await expect(
    pool.query('SELECT status FROM user_accounts WHERE id = $1', [target.id]),
  ).resolves.toMatchObject({ rows: [{ status: 'active' }] });
  await expect(
    pool.query('SELECT id FROM security_journal WHERE user_account_id = $1', [
      target.id,
    ]),
  ).resolves.toMatchObject({ rows: [] });
});

it('leaves the account open when erasure cannot be built and continues with other acts', async () => {
  const target = await account();
  const other = await account();
  const disabled = JSON.stringify({
    database: 'aihub',
    id: `sj_${ulid()}`,
    act: 'user.disabled',
    organization_id: null,
    user_account_id: other.id,
    recorded_at: '2026-12-20T09:00:00.000002Z',
    state: {},
  });
  const output: string[] = [];
  await expect(
    run(
      `${closedEntry(target.id, '000001')}\n${disabled}`,
      true,
      output,
      services(async () => 'already absent'),
      async () => {
        throw new Error('fixture factory failure');
      },
    ),
  ).rejects.toThrow('1 unresolved');
  await expectUnresolvedWithoutBlockingOtherAct(
    output,
    'erasure_unavailable',
    target.id,
    other.id,
  );
});

it('previews erasure_unavailable for closure and erasure-start entries', async () => {
  const target = await account();
  const other = await account('closed');
  const disabled = JSON.stringify({
    database: 'aihub',
    id: `sj_${ulid()}`,
    act: 'user.disabled',
    organization_id: null,
    user_account_id: actorId,
    recorded_at: '2026-12-20T09:00:00.000003Z',
    state: {},
  });
  const output: string[] = [];
  await expect(
    run(
      `${closedEntry(target.id, '000001')}\n${erasureEntry(other.id, '000002')}\n${disabled}`,
      false,
      output,
      services(async () => 'already absent'),
      async () => {
        throw new Error('factory unavailable');
      },
    ),
  ).rejects.toThrow('2 unresolved');
  expect(
    output.filter((line) => line.includes('"reason":"erasure_unavailable"')),
  ).toHaveLength(2);
  await expect(
    pool.query('SELECT status FROM user_accounts WHERE id = $1', [target.id]),
  ).resolves.toMatchObject({ rows: [{ status: 'active' }] });
});

it('orders an ownership transfer before closure in the full lost window', async () => {
  const previous = await account();
  const next = await account();
  const organizationId = `org_${ulid().toLowerCase()}`;
  await pool.query(
    `INSERT INTO organizations (id, name, status, entitlements, rate_limit_rpm, max_concurrent, monthly_request_quota, hard_stop_on_quota, created_at, updated_at)
     VALUES ($1, 'Transfer organization', 'active', ARRAY[]::text[], 60, 5, 100, false, now(), now())`,
    [organizationId],
  );
  await pool.query(
    `INSERT INTO organization_members (organization_id, user_account_id, role, status)
     VALUES ($1, $2, 'owner', 'active')`,
    [organizationId, previous.id],
  );
  const transfer = JSON.stringify({
    database: 'aihub',
    id: `sj_${ulid()}`,
    act: 'membership.ownership_transferred',
    organization_id: organizationId,
    user_account_id: null,
    recorded_at: '2026-12-20T09:00:00.000001Z',
    state: { previousOwnerId: previous.id, newOwnerId: next.id },
  });
  const close = closedEntry(previous.id, '000002');
  const erase = erasureEntry(previous.id, '000003');
  const payload = `${transfer}\n${close}\n${erase}`;
  const preview: string[] = [];
  await run(payload, false, preview);
  expect(preview.at(-1)).toContain('"would_apply":3');
  const output: string[] = [];
  await run(payload, true, output);
  expect(output.at(-1)).toContain('"unresolved":0');
  await expect(
    pool.query(
      'SELECT user_account_id, role, status FROM organization_members WHERE organization_id = $1 ORDER BY user_account_id',
      [organizationId],
    ),
  ).resolves.toMatchObject({
    rows: [
      { user_account_id: previous.id, role: 'admin', status: 'disabled' },
      { user_account_id: next.id, role: 'owner', status: 'active' },
    ],
  });
  const closedPrevious = await pool.query<{ status: string; username: string }>(
    'SELECT status, username FROM user_accounts WHERE id = $1',
    [previous.id],
  );
  expect(closedPrevious.rows).toHaveLength(1);
  expect(closedPrevious.rows[0]?.status).toBe('closed');
  expect(closedPrevious.rows[0]?.username).toMatch(/^closed~[a-z2-7]{24}$/);
  await expect(
    pool.query('SELECT id FROM auth_identities WHERE user_account_id = $1', [
      previous.id,
    ]),
  ).resolves.toMatchObject({ rows: [] });
  await expect(
    pool.query(
      'SELECT status FROM user_account_erasure_workflows WHERE user_account_id = $1',
      [previous.id],
    ),
  ).resolves.toMatchObject({ rows: [{ status: 'completed' }] });
  for (const id of [
    (JSON.parse(transfer) as { id: string }).id,
    (JSON.parse(close) as { id: string }).id,
    (JSON.parse(erase) as { id: string }).id,
  ])
    await expect(
      pool.query('SELECT id FROM security_journal WHERE id = $1', [id]),
    ).resolves.toMatchObject({ rows: [{ id }] });
});

it('previews absent and completed closure entries without inserting their markers', async () => {
  const absentId = `usr_${ulid()}`;
  const absent: string[] = [];
  await run(
    `${closedEntry(absentId, '000001')}\n${erasureEntry(absentId, '000002')}`,
    false,
    absent,
  );
  expect(absent.at(-1)).toContain('"absent":2');
  await expect(
    pool.query('SELECT count(*)::text AS count FROM security_journal'),
  ).resolves.toMatchObject({ rows: [{ count: '0' }] });
  const markAbsent: string[] = [];
  await run(
    `${closedEntry(absentId, '000001')}\n${erasureEntry(absentId, '000002')}`,
    true,
    markAbsent,
  );
  expect(markAbsent.at(-1)).toContain('"absent":2');

  const completed = await account('closed');
  const priorErasure = services(async () => 'already absent');
  await expect(
    priorErasure.repository.erase(completed.id),
  ).resolves.toMatchObject({ kind: 'erased' });
  const beforeCompletedPreview = await pool.query(
    'SELECT id FROM security_journal ORDER BY id',
  );
  const output: string[] = [];
  await run(
    `${closedEntry(completed.id, '000003')}\n${erasureEntry(completed.id, '000004')}`,
    false,
    output,
    priorErasure,
  );
  expect(output.at(-1)).toContain('"already_satisfied":2');
  await expect(
    pool.query('SELECT id FROM security_journal ORDER BY id'),
  ).resolves.toEqual(beforeCompletedPreview);
  const applyCompleted: string[] = [];
  const completedPayload = `${closedEntry(completed.id, '000003')}\n${erasureEntry(completed.id, '000004')}`;
  await run(completedPayload, true, applyCompleted, priorErasure);
  expect(applyCompleted.at(-1)).toContain('"already_satisfied":2');
});

it('finishes erasure for a closed account that had no workflow', async () => {
  const target = await account('closed');
  const output: string[] = [];
  const line = closedEntry(target.id);
  const record = JSON.parse(line) as { id: string };
  await run(line, true, output);
  expect(output.at(-1)).toContain('"applied":1');
  const workflow = await pool.query<{ status: string }>(
    'SELECT status FROM user_account_erasure_workflows WHERE user_account_id = $1',
    [target.id],
  );
  expect(workflow.rows).toEqual([{ status: 'completed' }]);
  await expect(
    pool.query('SELECT id FROM security_journal WHERE id = $1', [record.id]),
  ).resolves.toMatchObject({ rows: [{ id: record.id }] });
});
