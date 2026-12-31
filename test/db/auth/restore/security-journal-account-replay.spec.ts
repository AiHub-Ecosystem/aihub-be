import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from 'pg';
import { ulid } from 'ulid';

import { runSecurityJournalReapplyCommand } from '@/cli/commands/restore/security-journal-reapply';
import { Argon2PasswordHasher } from '@/modules/auth/local-credentials/infrastructure/argon2-password.hasher';
import { hashMfaRecoveryCode } from '@/modules/auth/mfa/application/mfa-policy';
import { authorizeMfaSession } from '@/modules/auth/shared/infrastructure/auth-mfa-session.guard';
import {
  adminDatabaseUrl,
  createTestPool,
  testDatabaseUrlAsRole,
} from '../../shared/database';
import { createFixturePrismaClient } from '../../shared/fixture-prisma-client';
import {
  prepareTenantIsolationTestRoles,
  releaseTenantIsolationTestRoles,
} from '../../shared/tenant-isolation-test-roles';

const RESTORE_POINT = '2026-12-20T09:00:00.000Z';
const NOW = new Date('2026-12-20T09:10:00.000Z');
const pool = createTestPool();
const runtime = createFixturePrismaClient(
  testDatabaseUrlAsRole('aihub_production_runtime'),
);
const hasher = new Argon2PasswordHasher();
let actorId = '';
let actor = '';

type Act =
  | 'password.reset'
  | 'password.changed'
  | 'mfa.factor_enabled'
  | 'mfa.factor_removed'
  | 'mfa.recovery_code_consumed'
  | 'mfa.recovery_codes_regenerated'
  | 'user.disabled';

async function seedAccount(
  status = 'active',
  options: {
    readonly password?: boolean;
    readonly passwordCount?: number;
    readonly factor?: 'pending' | 'enabled';
    readonly code?: string;
    readonly codes?: readonly {
      readonly code: string;
      readonly consumed?: boolean;
    }[];
  } = {},
): Promise<{
  id: string;
  username: string;
  email: string;
  oldPassword: string;
  oldHash?: string;
}> {
  const id = `usr_${ulid()}`;
  const username = `replay_${ulid().slice(0, 12).toLowerCase()}`;
  const email = `${ulid().toLowerCase()}@example.test`;
  const oldPassword = `old-${ulid()}`;
  const oldHash =
    options.password === false ? undefined : await hasher.hash(oldPassword);
  await pool.query(
    `INSERT INTO user_accounts (id, username, status, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $4)`,
    [id, username, status, NOW],
  );
  if (oldHash !== undefined) {
    for (let index = 0; index < (options.passwordCount ?? 1); index += 1) {
      await pool.query(
        `INSERT INTO auth_identities
           (id, user_account_id, provider, canonical_email, password_hash, created_at, updated_at)
         VALUES ($1, $2, 'password', $3, $4, $5, $5)`,
        [`auth_${ulid()}`, id, `${index}-${email}`, oldHash, NOW],
      );
    }
  }
  if (options.factor !== undefined) {
    await pool.query(
      `INSERT INTO user_mfa_factors
         (factor_id, user_account_id, secret_key_id, secret_ciphertext, status, created_at, updated_at)
       VALUES ($1, $2, 'test-key', 'test-ciphertext', $3, $4, $4)`,
      [`mfa_${ulid()}`, id, options.factor, NOW],
    );
  }
  const codes =
    options.codes ??
    (options.code === undefined ? [] : [{ code: options.code }]);
  for (const { code, consumed } of codes) {
    await pool.query(
      `INSERT INTO user_mfa_recovery_codes (user_account_id, code_hash, created_at, consumed_at)
       VALUES ($1, $2, $3, $4)`,
      [id, hashMfaRecoveryCode(code), NOW, consumed === true ? NOW : null],
    );
  }
  await seedOpenCredentials(id);
  return {
    id,
    username,
    email,
    oldPassword,
    ...(oldHash === undefined ? {} : { oldHash }),
  };
}

async function seedOpenCredentials(userId: string): Promise<void> {
  const digest = () =>
    createHash('sha256').update(randomBytes(32)).digest('hex');
  await pool.query(
    `INSERT INTO web_sessions (id, user_account_id, token_hash, created_at, expires_at, last_renewed_at)
     VALUES ($1, $2, $3, $4, $5, $4)`,
    [
      `wbs_${ulid()}`,
      userId,
      digest(),
      NOW,
      new Date(NOW.getTime() + 86_400_000),
    ],
  );
  await pool.query(
    `INSERT INTO refresh_tokens (id, family_id, user_account_id, token_hash, issued_at, expires_at)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [
      `rft_${ulid()}`,
      `rfs_${ulid()}`,
      userId,
      digest(),
      NOW,
      new Date(NOW.getTime() + 86_400_000),
    ],
  );
  await pool.query(
    `INSERT INTO email_verification_tokens (id, user_account_id, token_hash, expires_at, created_at)
     VALUES ($1, $2, $3, $4, $5)`,
    [
      `evt_${ulid()}`,
      userId,
      digest(),
      new Date(NOW.getTime() + 86_400_000),
      NOW,
    ],
  );
  await pool.query(
    `INSERT INTO password_reset_tokens (id, user_account_id, token_hash, expires_at, created_at)
     VALUES ($1, $2, $3, $4, $5)`,
    [
      `prt_${ulid()}`,
      userId,
      digest(),
      new Date(NOW.getTime() + 86_400_000),
      NOW,
    ],
  );
}

function line(
  act: Act,
  userAccountId: string,
  id = `sj_${ulid()}`,
  recordedAt = '2026-12-20T09:00:00.000001Z',
): string {
  return JSON.stringify({
    database: 'aihub',
    id,
    act,
    organization_id: null,
    user_account_id: userAccountId,
    recorded_at: recordedAt,
    state: {},
  });
}

async function run(
  payload: string,
  apply: boolean,
  output: string[],
  client = runtime,
): Promise<void> {
  const directory = mkdtempSync(join(tmpdir(), 'security-journal-account-'));
  const fence = join(directory, 'fence');
  writeFileSync(
    fence,
    `restore_point=${RESTORE_POINT}\nfence_time=2026-12-20T09:10:00.000Z\n`,
  );
  try {
    await runSecurityJournalReapplyCommand({
      databaseUrl: testDatabaseUrlAsRole('aihub_production_runtime'),
      database: 'aihub',
      actor,
      since: RESTORE_POINT,
      apply,
      allowEmpty: false,
      payload,
      client,
      env: { AIHUB_RESTORE_FENCE_MARKER: fence },
      emit: (entry) => output.push(entry),
    });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

async function snapshot(userIds: readonly string[]) {
  const accounts = await pool.query<{ id: string; status: string }>(
    'SELECT id, status FROM user_accounts WHERE id = ANY($1::text[]) ORDER BY id',
    [userIds],
  );
  const identities = await pool.query<{
    user_account_id: string;
    password_hash: string;
  }>(
    'SELECT user_account_id, password_hash FROM auth_identities WHERE user_account_id = ANY($1::text[]) ORDER BY user_account_id',
    [userIds],
  );
  const factors = await pool.query<{ user_account_id: string; status: string }>(
    'SELECT user_account_id, status FROM user_mfa_factors WHERE user_account_id = ANY($1::text[]) ORDER BY user_account_id',
    [userIds],
  );
  const codes = await pool.query<{
    user_account_id: string;
    code_hash: string;
    consumed_at: Date | null;
  }>(
    'SELECT user_account_id, code_hash, consumed_at FROM user_mfa_recovery_codes WHERE user_account_id = ANY($1::text[]) ORDER BY user_account_id, code_hash',
    [userIds],
  );
  const sessions = await pool.query<{
    user_account_id: string;
    revoked_at: Date | null;
  }>(
    'SELECT user_account_id, revoked_at FROM web_sessions WHERE user_account_id = ANY($1::text[]) ORDER BY id',
    [userIds],
  );
  const refresh = await pool.query<{
    user_account_id: string;
    revoked_at: Date | null;
  }>(
    'SELECT user_account_id, revoked_at FROM refresh_tokens WHERE user_account_id = ANY($1::text[]) ORDER BY id',
    [userIds],
  );
  const verification = await pool.query<{
    user_account_id: string;
    consumed_at: Date | null;
  }>(
    'SELECT user_account_id, consumed_at FROM email_verification_tokens WHERE user_account_id = ANY($1::text[]) ORDER BY id',
    [userIds],
  );
  const resets = await pool.query<{
    user_account_id: string;
    consumed_at: Date | null;
  }>(
    'SELECT user_account_id, consumed_at FROM password_reset_tokens WHERE user_account_id = ANY($1::text[]) ORDER BY id',
    [userIds],
  );
  const audits = await pool.query<{
    user_account_id: string | null;
    action: string;
    from_status: string | null;
    to_status: string | null;
  }>(
    'SELECT user_account_id, action, from_status, to_status FROM user_account_status_audits WHERE user_account_id = ANY($1::text[]) ORDER BY id',
    [userIds],
  );
  const journal = await pool.query<{
    id: string;
    act: string;
    user_account_id: string | null;
  }>(
    'SELECT id, act, user_account_id FROM security_journal WHERE user_account_id = ANY($1::text[]) ORDER BY id',
    [userIds],
  );
  return {
    accounts: accounts.rows,
    identities: identities.rows,
    factors: factors.rows,
    codes: codes.rows,
    sessions: sessions.rows,
    refresh: refresh.rows,
    verification: verification.rows,
    resets: resets.rows,
    audits: audits.rows,
    journal: journal.rows,
  };
}

beforeAll(async () => {
  const admin = new Client({ connectionString: adminDatabaseUrl() });
  await admin.connect();
  try {
    await prepareTenantIsolationTestRoles(admin);
  } finally {
    await admin.end();
  }
  actor = `journal_actor_${ulid().slice(0, 10).toLowerCase()}`;
  actorId = `usr_${ulid()}`;
  await pool.query(
    `INSERT INTO user_accounts (id, username, status, created_at, updated_at)
     VALUES ($1, $2, 'active', $3, $3)`,
    [actorId, actor, NOW],
  );
});

afterAll(async () => {
  const admin = new Client({ connectionString: adminDatabaseUrl() });
  await releaseTenantIsolationTestRoles(admin, async () => {
    try {
      await runtime.close();
    } finally {
      await pool.end();
    }
  });
});

it.each([
  ['password.reset', { password: true }, 'active'],
  ['password.changed', { password: true }, 'pending_verification'],
  [
    'mfa.factor_enabled',
    {
      password: true,
      factor: 'enabled',
      codes: [
        { code: 'factor-enabled-unused' },
        { code: 'factor-enabled-consumed', consumed: true },
      ],
    },
    'disabled',
  ],
  [
    'mfa.factor_removed',
    {
      password: true,
      factor: 'pending',
      codes: [
        { code: 'factor-removed-unused' },
        { code: 'factor-removed-consumed', consumed: true },
      ],
    },
    'active',
  ],
  [
    'mfa.recovery_code_consumed',
    { password: true, factor: 'enabled', code: 'single-use-recovery-code' },
    'active',
  ],
  [
    'mfa.recovery_codes_regenerated',
    { password: true, factor: 'enabled', code: 'single-use-recovery-code' },
    'active',
  ],
  ['user.disabled', { password: true }, 'active'],
] as const)(
  '%s previews, applies, and is held on the second run',
  async (act, options, status) => {
    const target = await seedAccount(status, options);
    const other = await seedAccount('active', {
      password: true,
      factor: 'enabled',
      code: 'untouched-account-recovery-code',
    });
    const before = await snapshot([target.id, other.id]);
    const otherBefore = await snapshot([other.id]);
    const payload = line(act, target.id);
    const preview: string[] = [];
    await run(payload, false, preview);
    expect(await snapshot([target.id, other.id])).toEqual(before);
    expect(preview.at(-1)).toContain('"would_apply":1');
    const previewContacts = JSON.parse(preview.at(-3) ?? 'null') as {
      user_accounts: string[];
    };
    expect(previewContacts.user_accounts).toContain(target.id);

    const output: string[] = [];
    await run(payload, true, output);
    expect(output.at(-1)).toContain('"applied":1');
    const contacts = JSON.parse(output.at(-3) ?? 'null') as {
      user_accounts: string[];
    };
    expect(contacts.user_accounts).toContain(target.id);
    expect(output.join('\n')).not.toContain(target.username);
    expect(output.join('\n')).not.toContain(target.email);
    expect(output.join('\n')).not.toContain(target.oldPassword);
    const after = await snapshot([target.id, other.id]);
    expect(await snapshot([other.id])).toEqual(otherBefore);
    const targetStatus = act === 'user.disabled' ? 'disabled' : status;
    expect(after.accounts.find(({ id }) => id === target.id)?.status).toBe(
      targetStatus,
    );
    const storedHash = after.identities.find(
      ({ user_account_id }) => user_account_id === target.id,
    )?.password_hash;
    if (storedHash === undefined)
      throw new Error('seeded password identity missing');
    const changesPassword =
      act === 'password.reset' ||
      act === 'password.changed' ||
      act === 'mfa.factor_enabled' ||
      act === 'mfa.factor_removed';
    expect(await hasher.verify(target.oldPassword, storedHash)).toBe(
      !changesPassword,
    );
    expect(storedHash.startsWith('$argon2id$')).toBe(true);
    expect(hasher.needsRehash(storedHash)).toBe(false);
    expect(storedHash === target.oldHash).toBe(!changesPassword);
    const keepsSessions =
      act === 'mfa.recovery_code_consumed' ||
      act === 'mfa.recovery_codes_regenerated';
    expect(
      after.factors.filter(
        ({ user_account_id }) => user_account_id === target.id,
      ),
    ).toHaveLength(keepsSessions ? 1 : 0);
    expect(
      after.codes.filter(
        ({ user_account_id, consumed_at }) =>
          user_account_id === target.id && consumed_at === null,
      ),
    ).toHaveLength(0);
    const factorAct =
      act === 'mfa.factor_enabled' || act === 'mfa.factor_removed';
    const recoveryAct =
      act === 'mfa.recovery_code_consumed' ||
      act === 'mfa.recovery_codes_regenerated';
    expect(
      after.codes.filter(
        ({ user_account_id }) => user_account_id === target.id,
      ),
    ).toHaveLength(factorAct ? 0 : recoveryAct ? 1 : 0);
    expect(
      after.sessions.filter(
        ({ user_account_id, revoked_at }) =>
          user_account_id === target.id && revoked_at === null,
      ),
    ).toHaveLength(keepsSessions ? 1 : 0);
    expect(
      after.refresh.filter(
        ({ user_account_id, revoked_at }) =>
          user_account_id === target.id && revoked_at === null,
      ),
    ).toHaveLength(keepsSessions ? 1 : 0);
    expect(
      after.verification.filter(
        ({ user_account_id, consumed_at }) =>
          user_account_id === target.id && consumed_at === null,
      ),
    ).toHaveLength(keepsSessions ? 1 : 0);
    expect(
      after.resets.filter(
        ({ user_account_id, consumed_at }) =>
          user_account_id === target.id && consumed_at === null,
      ),
    ).toHaveLength(keepsSessions ? 1 : 0);
    const targetAdmission = recoveryAct
      ? await runtime.transaction((transaction) =>
          authorizeMfaSession(
            transaction,
            target.id,
            {
              kind: 'recovery',
              codeHash: hashMfaRecoveryCode('single-use-recovery-code'),
            },
            NOW,
          ),
        )
      : undefined;
    expect(targetAdmission).toBeUndefined();
    expect(
      after.audits.filter(
        ({ user_account_id }) => user_account_id === target.id,
      ),
    ).toHaveLength(act === 'user.disabled' ? 1 : 0);
    const otherAdmission = await runtime.transaction((transaction) =>
      authorizeMfaSession(
        transaction,
        other.id,
        {
          kind: 'recovery',
          codeHash: hashMfaRecoveryCode('untouched-account-recovery-code'),
        },
        NOW,
      ),
    );
    expect(otherAdmission).toMatchObject({ userId: other.id });
    const appliedSnapshot = await snapshot([target.id, other.id]);
    const second: string[] = [];
    await run(payload, true, second);
    expect(second.at(-1)).toContain('"held":1');
    expect(await snapshot([target.id, other.id])).toEqual(appliedSnapshot);
  },
);

it('uses different unusable hashes and leaves password.changed without an identity settled', async () => {
  const first = await seedAccount('active', { passwordCount: 2 });
  const second = await seedAccount('active');
  const output: string[] = [];
  await run(
    `${line('password.reset', first.id)}\n${line('password.reset', second.id)}`,
    true,
    output,
  );
  const hashes = await pool.query<{ password_hash: string }>(
    'SELECT password_hash FROM auth_identities WHERE user_account_id = ANY($1::text[]) ORDER BY user_account_id',
    [[first.id, second.id]],
  );
  expect(hashes.rows).toHaveLength(3);
  const firstIdentities = await pool.query<{ password_hash: string }>(
    'SELECT password_hash FROM auth_identities WHERE user_account_id = $1 ORDER BY id',
    [first.id],
  );
  expect(firstIdentities.rows).toHaveLength(2);
  for (const { password_hash } of firstIdentities.rows)
    expect(await hasher.verify(first.oldPassword, password_hash)).toBe(false);
  const secondIdentity = await pool.query<{ password_hash: string }>(
    'SELECT password_hash FROM auth_identities WHERE user_account_id = $1',
    [second.id],
  );
  expect(firstIdentities.rows[0]?.password_hash).not.toBe(
    secondIdentity.rows[0]?.password_hash,
  );

  const noIdentity = await seedAccount('active', { password: false });
  const noIdentityOutput: string[] = [];
  await run(line('password.changed', noIdentity.id), true, noIdentityOutput);
  expect(noIdentityOutput.at(-1)).toContain('"already_satisfied":1');

  const noFactor = await seedAccount('active', { password: false });
  const noFactorOutput: string[] = [];
  await run(line('mfa.factor_removed', noFactor.id), true, noFactorOutput);
  expect(noFactorOutput.at(-1)).toContain('"already_satisfied":1');

  const spentCode = await seedAccount('active', { password: false });
  await pool.query(
    `INSERT INTO user_mfa_recovery_codes (user_account_id, code_hash, created_at, consumed_at)
     VALUES ($1, $2, $3, $3)`,
    [spentCode.id, hashMfaRecoveryCode('already-consumed'), NOW],
  );
  const spentOutput: string[] = [];
  await run(
    line('mfa.recovery_codes_regenerated', spentCode.id),
    true,
    spentOutput,
  );
  expect(spentOutput.at(-1)).toContain('"already_satisfied":1');
});

it('does not disable a closed account and nets a later restore over disable', async () => {
  const closed = await seedAccount('closed');
  const closedOutput: string[] = [];
  await run(line('user.disabled', closed.id), true, closedOutput);
  expect(closedOutput.at(-1)).toContain('"already_satisfied":1');

  const active = await seedAccount('active');
  const disable = line('user.disabled', active.id);
  const restore = line(
    'user.restored' as Act,
    active.id,
    `sj_${ulid()}`,
    '2026-12-20T09:00:00.000002Z',
  );
  const output: string[] = [];
  await run(`${disable}\n${restore}`, true, output);
  const row = await pool.query<{ status: string }>(
    'SELECT status FROM user_accounts WHERE id = $1',
    [active.id],
  );
  expect(row.rows[0]?.status).toBe('active');
  const markers = await pool.query<{ act: string }>(
    'SELECT act FROM security_journal WHERE user_account_id = $1 ORDER BY act',
    [active.id],
  );
  expect(markers.rows.map(({ act }) => act)).toEqual([
    'user.disabled',
    'user.restored',
  ]);
});

it('marks an absent User Account as absent without adding it to contacts', async () => {
  const absentId = `usr_${ulid()}`;
  const output: string[] = [];
  const payload = line('user.disabled', absentId);
  await run(payload, true, output);
  expect(output.at(-1)).toContain('"absent":1');
  const contacts = JSON.parse(output.at(-3) ?? 'null') as {
    user_accounts: string[];
  };
  expect(contacts.user_accounts).not.toContain(absentId);
  const stored = await pool.query<{ id: string }>(
    'SELECT id FROM security_journal WHERE user_account_id = $1',
    [absentId],
  );
  expect(stored.rows).toHaveLength(1);
});

it('rolls a failed credential replay back and continues with the next account', async () => {
  const first = await seedAccount('active');
  const second = await seedAccount('active');
  let failed = false;
  let transactions = 0;
  const faulting = new Proxy(runtime, {
    get(target, property, receiver) {
      if (property !== 'transaction')
        return Reflect.get(target, property, receiver) as unknown;
      return (...args: Parameters<typeof runtime.transaction>) => {
        transactions += 1;
        return target.transaction(async (transaction) => {
          const result = await args[0](transaction);
          if (transactions === 2 && !failed) {
            failed = true;
            throw new Error('private simulated failure');
          }
          return result;
        });
      };
    },
  });
  const firstRecord = JSON.parse(line('password.reset', first.id)) as {
    id: string;
  };
  const secondRecord = JSON.parse(line('password.reset', second.id)) as {
    id: string;
  };
  const output: string[] = [];
  await expect(
    run(
      `${line('password.reset', first.id, firstRecord.id, '2026-12-20T09:00:00.000001Z')}\n${line('password.reset', second.id, secondRecord.id, '2026-12-20T09:00:00.000002Z')}`,
      true,
      output,
      faulting,
    ),
  ).rejects.toThrow('1 unresolved');
  expect(output.join('\n')).not.toContain('private simulated failure');
  const firstMarker = await pool.query<{ id: string }>(
    'SELECT id FROM security_journal WHERE id = $1',
    [firstRecord.id],
  );
  const secondMarker = await pool.query<{ id: string }>(
    'SELECT id FROM security_journal WHERE id = $1',
    [secondRecord.id],
  );
  expect(firstMarker.rows).toEqual([]);
  expect(secondMarker.rows).toHaveLength(1);
  const firstHash = await pool.query<{ password_hash: string }>(
    'SELECT password_hash FROM auth_identities WHERE user_account_id = $1 ORDER BY id LIMIT 1',
    [first.id],
  );
  const secondHash = await pool.query<{ password_hash: string }>(
    'SELECT password_hash FROM auth_identities WHERE user_account_id = $1 ORDER BY id LIMIT 1',
    [second.id],
  );
  expect(
    await hasher.verify(first.oldPassword, firstHash.rows[0]!.password_hash),
  ).toBe(true);
  expect(
    await hasher.verify(second.oldPassword, secondHash.rows[0]!.password_hash),
  ).toBe(false);
  const firstSessions = await pool.query<{ revoked_at: Date | null }>(
    'SELECT revoked_at FROM web_sessions WHERE user_account_id = $1',
    [first.id],
  );
  expect(
    firstSessions.rows.every(({ revoked_at }) => revoked_at === null),
  ).toBe(true);
  const retry: string[] = [];
  await run(line('password.reset', first.id, firstRecord.id), true, retry);
  expect(retry.at(-1)).toContain('"applied":1');
});
