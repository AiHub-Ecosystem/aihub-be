import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from 'pg';
import { ulid } from 'ulid';

import { runSecurityJournalReapplyCommand } from '@/cli/commands/restore/security-journal-reapply';
import {
  REPLACE_IDENTITY_CONFIG_REPLAY_SQL,
  replayIdentityConfigSetInTransaction,
} from '@/modules/identity/organization-identity-configuration/infrastructure/postgres-organization-identity-config-replay';
import { jsonWebKeyThumbprint } from '@/modules/identity/public/operator-identity-config';
import { TEST_RSA_2048_MODULUS } from '@/modules/identity/testing/jwks-key-provider.spec-support';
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

let ORGANIZATION_A = '';
let ORGANIZATION_B = '';
let ACTOR_ID = '';
let ACTOR = '';
let actorCounter = 0;
const RESTORE_POINT = '2026-12-20T09:00:00.000Z';

const pool = createTestPool();
const runtime = createFixturePrismaClient(
  testDatabaseUrlAsRole('aihub_production_runtime'),
);

type ConfigInput = {
  organizationId: string;
  issuer: string;
  jwksUrl: string | null;
  publicKeysJwks: { keys: readonly Record<string, unknown>[] } | null;
  allowedAlgorithms: readonly ('RS256' | 'ES256')[];
  maxAssertionTtlSeconds: number;
  status: 'active' | 'disabled';
  revision: string;
  jwksCacheVersion: string;
};

function keySet() {
  return {
    keys: [
      { kty: 'RSA', n: TEST_RSA_2048_MODULUS, e: 'AQAB', kid: 'replay-key' },
    ],
  };
}

function setState(
  issuer: string,
  values: Partial<Omit<ConfigInput, 'organizationId' | 'issuer'>> = {},
) {
  return {
    issuer,
    jwksUrl: `https://${new URL(issuer).host}/jwks`,
    publicKeysJwks: null,
    allowedAlgorithms: ['RS256'] as const,
    maxAssertionTtlSeconds: 300,
    status: 'active' as const,
    revision: '3',
    jwksCacheVersion: '8',
    ...values,
  };
}

function wire(
  id: string,
  act:
    | 'organization.identity_config_set'
    | 'organization.identity_issuer_released',
  organizationId: string,
  state: Record<string, unknown>,
  recordedAt = '2026-12-20T09:00:00.000001Z',
): string {
  return JSON.stringify({
    database: 'aihub',
    id: `sj_${id}`,
    act,
    organization_id: organizationId,
    user_account_id: null,
    recorded_at: recordedAt,
    state,
  });
}

function configSet(
  org: string,
  issuer: string,
  id = ulid(),
  state = setState(issuer),
) {
  return wire(id, 'organization.identity_config_set', org, state);
}

async function insertOrganization(id: string): Promise<void> {
  await pool.query('INSERT INTO organizations (id, name) VALUES ($1, $1)', [
    id,
  ]);
}

async function insertConfig(
  organizationId: string,
  input: Partial<ConfigInput> = {},
): Promise<void> {
  const issuer = input.issuer ?? `https://${organizationId}.identity.test`;
  await pool.query(
    `INSERT INTO organization_identity_configs
       (organization_id, issuer, jwks_url, public_keys_jwks, allowed_algorithms,
        max_assertion_ttl_seconds, status, revision, jwks_cache_version,
        issuer_claimed)
     VALUES ($1, $2, $3, $4::jsonb, $5::text[], $6, $7, $8::bigint,
             $9::bigint, $10)`,
    [
      organizationId,
      issuer,
      input.jwksUrl ?? `${issuer}/jwks`,
      input.publicKeysJwks === undefined || input.publicKeysJwks === null
        ? null
        : JSON.stringify(input.publicKeysJwks),
      input.allowedAlgorithms ?? ['RS256'],
      input.maxAssertionTtlSeconds ?? 300,
      input.status ?? 'active',
      input.revision ?? '7',
      input.jwksCacheVersion ?? '11',
      input.status !== 'disabled',
    ],
  );
}

async function snapshot(organizationId: string) {
  const config = await pool.query<{
    organization_id: string;
    issuer: string;
    jwks_url: string | null;
    public_keys_jwks: unknown;
    allowed_algorithms: string[];
    max_assertion_ttl_seconds: number;
    status: string;
    created_at: Date;
    updated_at: Date;
    revision: string;
    jwks_cache_version: string;
    issuer_claimed: boolean;
  }>(
    `SELECT organization_id, issuer, jwks_url, public_keys_jwks,
            allowed_algorithms, max_assertion_ttl_seconds, status,
            created_at, updated_at, revision, jwks_cache_version, issuer_claimed
     FROM organization_identity_configs WHERE organization_id = $1`,
    [organizationId],
  );
  const audits = await pool.query<{
    action: string;
    detail: Record<string, unknown>;
  }>(
    `SELECT action, detail FROM organization_audit_events
     WHERE organization_id = $1 ORDER BY occurred_at, id`,
    [organizationId],
  );
  const journal = await pool.query<{
    id: string;
    act: string;
    state: Record<string, unknown>;
  }>(
    `SELECT id, act, state FROM security_journal
     WHERE organization_id = $1 ORDER BY id`,
    [organizationId],
  );
  return { config: config.rows, audits: audits.rows, journal: journal.rows };
}

async function expectCurrentConfig(
  organizationId: string,
  expected: Partial<Awaited<ReturnType<typeof snapshot>>['config'][number]>,
): Promise<void> {
  expect((await snapshot(organizationId)).config[0]).toMatchObject(expected);
}

function expectNoUnresolved(output: readonly string[]): void {
  expect(output.at(-1)).toContain('"unresolved":0');
}

function entryOutcome(
  output: readonly string[],
  entryId: string,
): { entry_id: string; outcome: string; reason?: string } {
  for (const line of output) {
    const value: unknown = JSON.parse(line);
    if (
      typeof value === 'object' &&
      value !== null &&
      !Array.isArray(value) &&
      'entry_id' in value &&
      value['entry_id'] === entryId &&
      'outcome' in value &&
      typeof value['outcome'] === 'string'
    ) {
      return {
        entry_id: entryId,
        outcome: value['outcome'],
        ...('reason' in value && typeof value['reason'] === 'string'
          ? { reason: value['reason'] }
          : {}),
      };
    }
  }
  throw new Error(
    `No outcome line found for security journal entry ${entryId}`,
  );
}

async function run(
  payload: string,
  apply = true,
  emit: string[] = [],
  activeClient = runtime,
): Promise<void> {
  const temp = mkdtempSync(join(tmpdir(), 'security-journal-identity-'));
  const fence = join(temp, 'fence');
  writeFileSync(
    fence,
    `restore_point=${RESTORE_POINT}\nfence_time=2026-12-20T09:10:00.000Z\n`,
  );
  try {
    await runSecurityJournalReapplyCommand({
      databaseUrl: testDatabaseUrlAsRole('aihub_production_runtime'),
      database: 'aihub',
      actor: ACTOR,
      since: RESTORE_POINT,
      apply,
      allowEmpty: false,
      payload,
      client: activeClient,
      env: { AIHUB_RESTORE_FENCE_MARKER: fence },
      emit: (line) => emit.push(line),
    });
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

function failRunTransactionOnce(failOnCall: number): typeof runtime {
  let calls = 0;
  let failed = false;
  return new Proxy(runtime, {
    get(target, property, receiver) {
      if (property !== '$transaction')
        return Reflect.get(target, property, receiver) as unknown;
      return (...args: Parameters<typeof runtime.$transaction>) => {
        calls += 1;
        if (!failed && calls === failOnCall) {
          failed = true;
          return Promise.reject(new Error('transient replay failure'));
        }
        return target.$transaction(...args);
      };
    },
  });
}

async function withAdminDatabase(operation: (admin: Client) => Promise<void>) {
  const admin = new Client({ connectionString: adminDatabaseUrl() });
  await admin.connect();
  try {
    await operation(admin);
  } finally {
    await admin.end();
  }
}

beforeAll(async () => await withAdminDatabase(prepareTenantIsolationTestRoles));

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

beforeEach(async () => {
  ORGANIZATION_A = `org_security_journal_identity_a_${ulid()}`;
  ORGANIZATION_B = `org_security_journal_identity_b_${ulid()}`;
  ACTOR_ID = `usr_${ulid()}`;
  ACTOR = `identity-replay-operator-${++actorCounter}`;
  await pool.query(
    `INSERT INTO user_accounts (id, username, status, created_at, updated_at)
     VALUES ($1, $2, 'active', clock_timestamp(), clock_timestamp())`,
    [ACTOR_ID, ACTOR],
  );
  await insertOrganization(ORGANIZATION_A);
  await insertOrganization(ORGANIZATION_B);
});

describe('identity configuration journal replay under tenant RLS', () => {
  it('writes every table column through its replacement SQL', async () => {
    const match =
      /INSERT INTO organization_identity_configs \(([\s\S]*?)\)\s*VALUES/.exec(
        REPLACE_IDENTITY_CONFIG_REPLAY_SQL,
      );
    expect(match?.[1]).toBeDefined();
    const written = (match?.[1] ?? '')
      .split(',')
      .map((column) => column.trim())
      .filter((column) => column.length > 0);
    const schema = await pool.query<{ column_name: string }>(
      `SELECT column_name FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name = 'organization_identity_configs'
       ORDER BY ordinal_position`,
    );
    expect(written).toEqual(schema.rows.map(({ column_name }) => column_name));
  });

  it('replaces an existing configuration, advances both versions above both inputs, and stamps the audit and journal', async () => {
    await insertConfig(ORGANIZATION_A, {
      revision: '20',
      jwksCacheVersion: '40',
    });
    const before = await snapshot(ORGANIZATION_A);
    const state = setState('https://new.identity.test', {
      revision: '90',
      jwksCacheVersion: '5',
      publicKeysJwks: keySet(),
      jwksUrl: null,
    });
    const entry = wire(
      ulid(),
      'organization.identity_config_set',
      ORGANIZATION_A,
      state,
    );
    await run(entry);
    const after = await snapshot(ORGANIZATION_A);
    expect(after.config).toMatchObject([
      {
        issuer: 'https://new.identity.test',
        revision: '1000090',
        jwks_cache_version: '1000040',
        issuer_claimed: true,
      },
    ]);
    expect(after.config[0]?.created_at).toEqual(before.config[0]?.created_at);
    expect(after.config[0]?.updated_at.getTime()).toBeGreaterThanOrEqual(
      before.config[0]?.updated_at.getTime() ?? 0,
    );
    expect(after.audits).toHaveLength(1);
    const entryId = (JSON.parse(entry) as { id: string }).id;
    const thumbprint = jsonWebKeyThumbprint(keySet().keys[0]!);
    expect(after.audits[0]).toMatchObject({
      action: 'organization.identity_config_set',
      detail: {
        sourceKind: 'inline',
        securityJournalEntryId: entryId,
        securityJournalRecordedAt: '2026-12-20T09:00:00.000001Z',
        keyThumbprints: [thumbprint],
      },
    });
    expect(after.journal).toHaveLength(2);
    expect(
      after.journal.some(
        (entry) =>
          entry.state['revision'] === '1000090' &&
          entry.state['jwksCacheVersion'] === '1000040',
      ),
    ).toBe(true);
    const afterFirstRun = await snapshot(ORGANIZATION_A);
    await run(entry);
    expect(await snapshot(ORGANIZATION_A)).toEqual(afterFirstRun);
  });

  it('sets versions above restored values when the restored versions are larger', async () => {
    await insertConfig(ORGANIZATION_A, {
      revision: '9000000',
      jwksCacheVersion: '8000000',
    });
    const entry = configSet(
      ORGANIZATION_A,
      'https://journal.identity.test',
      ulid(),
      setState('https://journal.identity.test', {
        revision: '4',
        jwksCacheVersion: '5',
      }),
    );
    await run(entry);
    const after = await snapshot(ORGANIZATION_A);
    expect(after.config[0]).toMatchObject({
      revision: '10000000',
      jwks_cache_version: '9000000',
    });
  });

  it('creates a missing configuration and treats identical content as a versioned write', async () => {
    const first = configSet(ORGANIZATION_A, 'https://created.identity.test');
    await run(first);
    const before = await snapshot(ORGANIZATION_A);
    expect(before.config[0]).toMatchObject({
      revision: '1000003',
      jwks_cache_version: '1000008',
    });
    const second = configSet(
      ORGANIZATION_A,
      'https://created.identity.test',
      ulid(),
      setState('https://created.identity.test', {
        revision: '3',
        jwksCacheVersion: '8',
      }),
    );
    await run(second);
    const after = await snapshot(ORGANIZATION_A);
    expect(BigInt(after.config[0]?.revision as string)).toBeGreaterThan(
      BigInt(before.config[0]?.revision as string),
    );
    expect(after.audits).toHaveLength(2);
  });

  it('applies two configuration entries in order and leaves the second configuration', async () => {
    const first = configSet(ORGANIZATION_A, 'https://first.identity.test');
    const second = configSet(
      ORGANIZATION_A,
      'https://second.identity.test',
      ulid(),
      setState('https://second.identity.test', {
        revision: '4',
        jwksCacheVersion: '9',
      }),
    ).replace('2026-12-20T09:00:00.000001Z', '2026-12-20T09:00:00.000002Z');
    await run(`${first}\n${second}`);
    expect((await snapshot(ORGANIZATION_A)).config[0]?.issuer).toBe(
      'https://second.identity.test',
    );
  });

  it('reclaims a released issuer when a disabled configuration set is replayed', async () => {
    await insertConfig(ORGANIZATION_A, {
      issuer: 'https://disabled.identity.test',
      status: 'disabled',
    });
    const entry = configSet(
      ORGANIZATION_A,
      'https://disabled.identity.test',
      ulid(),
      setState('https://disabled.identity.test', { status: 'disabled' }),
    );
    const entryId = (JSON.parse(entry) as { id: string }).id;
    const output: string[] = [];
    await run(entry, true, output);
    expect(entryOutcome(output, entryId)).toMatchObject({ outcome: 'applied' });
    expect((await snapshot(ORGANIZATION_A)).config[0]?.issuer_claimed).toBe(
      true,
    );
  });

  it('refuses to reclaim a disabled issuer already claimed by another Organization', async () => {
    const issuer = 'https://reclaimed.identity.test';
    await insertConfig(ORGANIZATION_A, { issuer, status: 'disabled' });
    await insertConfig(ORGANIZATION_B, { issuer });
    const entry = configSet(
      ORGANIZATION_A,
      issuer,
      ulid(),
      setState(issuer, { status: 'disabled' }),
    );
    const entryId = (JSON.parse(entry) as { id: string }).id;
    const beforeA = await snapshot(ORGANIZATION_A);
    const beforeB = await snapshot(ORGANIZATION_B);
    const output: string[] = [];

    await expect(run(entry, true, output)).rejects.toThrow('1 unresolved');

    expect(entryOutcome(output, entryId)).toMatchObject({
      outcome: 'unresolved',
      reason: 'issuer_claimed_elsewhere',
    });
    expect(await snapshot(ORGANIZATION_A)).toEqual(beforeA);
    expect(await snapshot(ORGANIZATION_B)).toEqual(beforeB);
  });

  it('disables a stored cross-origin configuration using its existing content', async () => {
    const issuer = 'https://legacy.identity.test';
    const legacyJwksUrl = 'https://old-jwks.other.test/keys';
    await insertConfig(ORGANIZATION_A, {
      issuer,
      jwksUrl: legacyJwksUrl,
      revision: '20',
      jwksCacheVersion: '40',
    });
    const entry = configSet(
      ORGANIZATION_A,
      issuer,
      ulid(),
      setState(issuer, {
        jwksUrl: legacyJwksUrl,
        status: 'disabled',
        revision: '90',
        jwksCacheVersion: '5',
      }),
    );
    const entryId = (JSON.parse(entry) as { id: string }).id;
    const output: string[] = [];

    await run(entry, true, output);

    expect(entryOutcome(output, entryId)).toMatchObject({ outcome: 'applied' });
    const after = await snapshot(ORGANIZATION_A);
    expect(after.config[0]).toMatchObject({
      issuer,
      jwks_url: legacyJwksUrl,
      status: 'disabled',
      revision: '1000090',
      jwks_cache_version: '1000040',
      issuer_claimed: true,
    });
    expect(after.audits).toHaveLength(1);
    expect(after.audits[0]).toMatchObject({
      action: 'organization.identity_config_set',
      detail: { securityJournalEntryId: entryId, keyThumbprints: [] },
    });
    expect(after.journal).toHaveLength(2);
  });

  it('keeps an invalid active configuration unresolved without changing it', async () => {
    const issuer = 'https://legacy-active.identity.test';
    const legacyJwksUrl = 'https://old-jwks.other.test/active-keys';
    await insertConfig(ORGANIZATION_A, {
      issuer,
      jwksUrl: legacyJwksUrl,
      revision: '20',
      jwksCacheVersion: '40',
    });
    const entry = configSet(
      ORGANIZATION_A,
      issuer,
      ulid(),
      setState(issuer, {
        jwksUrl: legacyJwksUrl,
        status: 'active',
        revision: '90',
        jwksCacheVersion: '5',
      }),
    );
    const entryId = (JSON.parse(entry) as { id: string }).id;
    const before = await snapshot(ORGANIZATION_A);
    const output: string[] = [];

    await expect(run(entry, true, output)).rejects.toThrow('1 unresolved');

    expect(entryOutcome(output, entryId)).toMatchObject({
      outcome: 'unresolved',
      reason: 'invalid_configuration',
    });
    expect(await snapshot(ORGANIZATION_A)).toEqual(before);
  });

  it('treats a disabled cross-origin entry without a configuration row as absent', async () => {
    const issuer = 'https://missing-disabled.identity.test';
    const entry = configSet(
      ORGANIZATION_A,
      issuer,
      ulid(),
      setState(issuer, {
        jwksUrl: 'https://legacy-other-origin.identity.test/jwks',
        status: 'disabled',
      }),
    );
    const entryId = (JSON.parse(entry) as { id: string }).id;
    const output: string[] = [];

    await run(entry, true, output);

    expect(entryOutcome(output, entryId)).toMatchObject({ outcome: 'absent' });
    expect((await snapshot(ORGANIZATION_A)).config).toEqual([]);
  });

  it('releases an issuer and raises versions even when it was already released', async () => {
    await insertConfig(ORGANIZATION_A, {
      issuer: 'https://release.identity.test',
    });
    const release = wire(
      ulid(),
      'organization.identity_issuer_released',
      ORGANIZATION_A,
      {
        issuer: 'https://release.identity.test',
        revision: '12',
        jwksCacheVersion: '20',
      },
    );
    await run(release);
    const afterRelease = await snapshot(ORGANIZATION_A);
    expect(afterRelease.config[0]).toMatchObject({
      status: 'disabled',
      issuer_claimed: false,
      revision: '1000012',
      jwks_cache_version: '1000020',
    });
    expect(afterRelease.audits).toHaveLength(1);
    expect(
      afterRelease.journal.some(
        (entry) =>
          entry.state['revision'] === '1000012' &&
          entry.state['jwksCacheVersion'] === '1000020',
      ),
    ).toBe(true);
    const already = wire(
      ulid(),
      'organization.identity_issuer_released',
      ORGANIZATION_A,
      {
        issuer: 'https://release.identity.test',
        revision: '1',
        jwksCacheVersion: '1',
      },
    ).replace('2026-12-20T09:00:00.000001Z', '2026-12-20T09:00:00.000002Z');
    await run(already);
    const afterAlready = await snapshot(ORGANIZATION_A);
    expect(afterAlready.config[0]).toMatchObject({
      revision: '2000012',
      jwks_cache_version: '2000020',
    });
    expect(afterAlready.audits).toHaveLength(1);
  });

  it('settles an absent organization and refuses an issuer mismatch without changing the row', async () => {
    const absent = 'org_security_journal_identity_absent';
    await run(configSet(absent, 'https://absent.identity.test'));
    const absentRelease = wire(
      ulid(),
      'organization.identity_issuer_released',
      ORGANIZATION_A,
      {
        issuer: 'https://missing.identity.test',
        revision: '3',
        jwksCacheVersion: '4',
      },
    );
    const absentOutput: string[] = [];
    await run(absentRelease, true, absentOutput);
    expect(absentOutput.at(-1)).toContain('"absent":1');
    expect((await snapshot(ORGANIZATION_A)).journal).toHaveLength(1);
    await insertConfig(ORGANIZATION_A, {
      issuer: 'https://current.identity.test',
    });
    const release = wire(
      ulid(),
      'organization.identity_issuer_released',
      ORGANIZATION_A,
      {
        issuer: 'https://different.identity.test',
        revision: '3',
        jwksCacheVersion: '4',
      },
    );
    const before = await snapshot(ORGANIZATION_A);
    await expect(run(release)).rejects.toThrow('1 unresolved');
    expect(await snapshot(ORGANIZATION_A)).toEqual(before);
  });

  it('refuses unsafe URLs as invalid configuration and rolls back the marker', async () => {
    const unsafe = configSet(
      ORGANIZATION_A,
      'https://unsafe.identity.test',
      ulid(),
      setState('https://unsafe.identity.test', {
        jwksUrl: 'http://unsafe.identity.test/jwks',
      }),
    );
    const output: string[] = [];
    await expect(run(unsafe, true, output)).rejects.toThrow('1 unresolved');
    expect(output.some((line) => line.includes('invalid_configuration'))).toBe(
      true,
    );
    expect(await snapshot(ORGANIZATION_A)).toEqual({
      config: [],
      audits: [],
      journal: [],
    });
  });

  it('releases an issuer before another Organization claims it, in preview and apply', async () => {
    await insertConfig(ORGANIZATION_A, {
      issuer: 'https://shared.identity.test',
    });
    await insertConfig(ORGANIZATION_B, {
      issuer: 'https://other.identity.test',
    });
    const release = wire(
      ulid(),
      'organization.identity_issuer_released',
      ORGANIZATION_A,
      {
        issuer: 'https://shared.identity.test',
        revision: '3',
        jwksCacheVersion: '8',
      },
    );
    const claim = configSet(
      ORGANIZATION_B,
      'https://shared.identity.test',
      ulid(),
      setState('https://shared.identity.test', {
        revision: '3',
        jwksCacheVersion: '8',
      }),
    ).replace('2026-12-20T09:00:00.000001Z', '2026-12-20T09:00:00.000002Z');
    const before = await snapshot(ORGANIZATION_A);
    const otherBefore = await snapshot(ORGANIZATION_B);
    const output: string[] = [];
    await run(`${release}\n${claim}`, false, output);
    expect(await snapshot(ORGANIZATION_A)).toEqual(before);
    expect(await snapshot(ORGANIZATION_B)).toEqual(otherBefore);
    expect(
      output.filter((line) => line.includes('"outcome":"would_apply"')),
    ).toHaveLength(2);
    await run(`${release}\n${claim}`);
    expect((await snapshot(ORGANIZATION_A)).config[0]?.issuer_claimed).toBe(
      false,
    );
    expect((await snapshot(ORGANIZATION_B)).config[0]?.issuer).toBe(
      'https://shared.identity.test',
    );
  });

  it('rolls back a conflicting marker and continues to a later entry', async () => {
    await insertConfig(ORGANIZATION_A, { issuer: 'https://a.identity.test' });
    await insertConfig(ORGANIZATION_B, {
      issuer: 'https://claimed.identity.test',
    });
    const conflict = configSet(ORGANIZATION_A, 'https://claimed.identity.test');
    const later = wire(
      ulid(),
      'organization.identity_issuer_released',
      ORGANIZATION_A,
      {
        issuer: 'https://a.identity.test',
        revision: '4',
        jwksCacheVersion: '5',
      },
    ).replace('2026-12-20T09:00:00.000001Z', '2026-12-20T09:00:00.000002Z');
    const output: string[] = [];
    const conflictId = JSON.parse(conflict) as { id: string };
    const laterId = JSON.parse(later) as { id: string };
    await expect(run(`${conflict}\n${later}`, true, output)).rejects.toThrow(
      '1 unresolved',
    );
    expect(
      output.some((line) => line.includes('issuer_claimed_elsewhere')),
    ).toBe(true);
    const rows = await pool.query<{ id: string }>(
      'SELECT id FROM security_journal WHERE id = ANY($1::text[])',
      [[conflictId.id, laterId.id]],
    );
    expect(rows.rows.map(({ id }) => id)).toEqual([laterId.id]);
  });

  it('does not restore an older key set after its transient failure and a later held set', async () => {
    const issuer1 = 'https://retry-k1.identity.test';
    const issuer2 = 'https://retry-k2.identity.test';
    const key1 = { ...keySet().keys[0]!, kid: 'K1' };
    const key2 = { ...keySet().keys[0]!, kid: 'K2' };
    await insertConfig(ORGANIZATION_A, {
      issuer: 'https://retry-base.identity.test',
    });
    const first = configSet(
      ORGANIZATION_A,
      issuer1,
      ulid(),
      setState(issuer1, { jwksUrl: null, publicKeysJwks: { keys: [key1] } }),
    );
    const second = configSet(
      ORGANIZATION_A,
      issuer2,
      ulid(),
      setState(issuer2, { jwksUrl: null, publicKeysJwks: { keys: [key2] } }),
    ).replace('2026-12-20T09:00:00.000001Z', '2026-12-20T09:00:00.000002Z');
    const firstOutput: string[] = [];
    await expect(
      run(`${first}\n${second}`, true, firstOutput, failRunTransactionOnce(2)),
    ).rejects.toThrow('1 unresolved');
    await expectCurrentConfig(ORGANIZATION_A, {
      issuer: issuer2,
      public_keys_jwks: { keys: [key2] },
      status: 'active',
      issuer_claimed: true,
    });
    const secondOutput: string[] = [];
    await run(`${first}\n${second}`, true, secondOutput);
    expect(
      secondOutput.some((line) => line.includes('superseded_by_held_identity')),
    ).toBe(true);
    expectNoUnresolved(secondOutput);
    await expectCurrentConfig(ORGANIZATION_A, {
      issuer: issuer2,
      public_keys_jwks: { keys: [key2] },
      status: 'active',
      issuer_claimed: true,
    });
  });

  it('keeps a later set after an earlier issuer conflict is freed', async () => {
    const blockedIssuer = 'https://retry-blocked.identity.test';
    const laterIssuer = 'https://retry-later.identity.test';
    await insertConfig(ORGANIZATION_A, {
      issuer: 'https://retry-conflict-base.identity.test',
    });
    await insertConfig(ORGANIZATION_B, { issuer: blockedIssuer });
    const first = configSet(ORGANIZATION_A, blockedIssuer);
    const second = configSet(ORGANIZATION_A, laterIssuer).replace(
      '2026-12-20T09:00:00.000001Z',
      '2026-12-20T09:00:00.000002Z',
    );
    const firstOutput: string[] = [];
    await expect(run(`${first}\n${second}`, true, firstOutput)).rejects.toThrow(
      '1 unresolved',
    );
    expect(
      firstOutput.some((line) => line.includes('issuer_claimed_elsewhere')),
    ).toBe(true);
    await pool.query(
      `UPDATE organization_identity_configs SET status = 'disabled', issuer_claimed = false
       WHERE organization_id = $1`,
      [ORGANIZATION_B],
    );
    const secondOutput: string[] = [];
    await run(`${first}\n${second}`, true, secondOutput);
    expect(
      secondOutput.some((line) => line.includes('superseded_by_held_identity')),
    ).toBe(true);
    expectNoUnresolved(secondOutput);
    await expectCurrentConfig(ORGANIZATION_A, {
      issuer: laterIssuer,
      public_keys_jwks: null,
      status: 'active',
      issuer_claimed: true,
    });
  });

  it('does not replay a failed release after a later set is held', async () => {
    const releasedIssuer = 'https://retry-release.identity.test';
    const laterIssuer = 'https://retry-release-later.identity.test';
    await insertConfig(ORGANIZATION_A, { issuer: releasedIssuer });
    const first = wire(
      ulid(),
      'organization.identity_issuer_released',
      ORGANIZATION_A,
      {
        issuer: releasedIssuer,
        revision: '3',
        jwksCacheVersion: '8',
      },
    );
    const second = configSet(ORGANIZATION_A, laterIssuer).replace(
      '2026-12-20T09:00:00.000001Z',
      '2026-12-20T09:00:00.000002Z',
    );
    const firstOutput: string[] = [];
    await expect(
      run(`${first}\n${second}`, true, firstOutput, failRunTransactionOnce(2)),
    ).rejects.toThrow('1 unresolved');
    await expectCurrentConfig(ORGANIZATION_A, {
      issuer: laterIssuer,
      status: 'active',
      issuer_claimed: true,
    });
    const secondOutput: string[] = [];
    await run(`${first}\n${second}`, true, secondOutput);
    expect(
      secondOutput.some((line) => line.includes('superseded_by_held_identity')),
    ).toBe(true);
    expectNoUnresolved(secondOutput);
    await expectCurrentConfig(ORGANIZATION_A, {
      issuer: laterIssuer,
      status: 'active',
      issuer_claimed: true,
    });
  });

  it('shows an invalid later set as unresolved in preview after an earlier set', async () => {
    await insertConfig(ORGANIZATION_A, {
      issuer: 'https://preview-invalid-base.identity.test',
    });
    const first = configSet(
      ORGANIZATION_A,
      'https://preview-valid.identity.test',
    );
    const invalid = configSet(
      ORGANIZATION_A,
      'https://preview-invalid.identity.test',
      ulid(),
      setState('https://preview-invalid.identity.test', {
        jwksUrl: 'http://preview-invalid.identity.test/jwks',
      }),
    ).replace('2026-12-20T09:00:00.000001Z', '2026-12-20T09:00:00.000002Z');
    const output: string[] = [];
    const before = await snapshot(ORGANIZATION_A);
    await expect(run(`${first}\n${invalid}`, false, output)).rejects.toThrow(
      '1 unresolved',
    );
    expect(await snapshot(ORGANIZATION_A)).toEqual(before);
    expect(output.some((line) => line.includes('invalid_configuration'))).toBe(
      true,
    );
  });

  it('shows a later issuer conflict as unresolved in preview after an earlier set', async () => {
    const claimedIssuer = 'https://preview-claimed.identity.test';
    await insertConfig(ORGANIZATION_A, {
      issuer: 'https://preview-conflict-base.identity.test',
    });
    await insertConfig(ORGANIZATION_B, { issuer: claimedIssuer });
    const first = configSet(
      ORGANIZATION_A,
      'https://preview-first.identity.test',
    );
    const conflict = configSet(ORGANIZATION_A, claimedIssuer).replace(
      '2026-12-20T09:00:00.000001Z',
      '2026-12-20T09:00:00.000002Z',
    );
    const output: string[] = [];
    const beforeA = await snapshot(ORGANIZATION_A);
    const beforeB = await snapshot(ORGANIZATION_B);
    await expect(run(`${first}\n${conflict}`, false, output)).rejects.toThrow(
      '1 unresolved',
    );
    expect(await snapshot(ORGANIZATION_A)).toEqual(beforeA);
    expect(await snapshot(ORGANIZATION_B)).toEqual(beforeB);
    expect(
      output.some((line) => line.includes('issuer_claimed_elsewhere')),
    ).toBe(true);
  });

  it('previews and applies a set, release and cross-Organization claim in order', async () => {
    const sharedIssuer = 'https://preview-release-claim.identity.test';
    await insertConfig(ORGANIZATION_A, { issuer: sharedIssuer });
    await insertConfig(ORGANIZATION_B, {
      issuer: 'https://preview-chain-other.identity.test',
    });
    const set = configSet(
      ORGANIZATION_A,
      sharedIssuer,
      ulid(),
      setState(sharedIssuer, { jwksUrl: null, publicKeysJwks: keySet() }),
    );
    const release = wire(
      ulid(),
      'organization.identity_issuer_released',
      ORGANIZATION_A,
      {
        issuer: sharedIssuer,
        revision: '4',
        jwksCacheVersion: '9',
      },
    ).replace('2026-12-20T09:00:00.000001Z', '2026-12-20T09:00:00.000002Z');
    const claim = configSet(
      ORGANIZATION_B,
      sharedIssuer,
      ulid(),
      setState(sharedIssuer, { jwksUrl: null, publicKeysJwks: keySet() }),
    ).replace('2026-12-20T09:00:00.000001Z', '2026-12-20T09:00:00.000003Z');
    const payload = `${set}\n${release}\n${claim}`;
    const beforeA = await snapshot(ORGANIZATION_A);
    const beforeB = await snapshot(ORGANIZATION_B);
    const preview: string[] = [];
    await run(payload, false, preview);
    expect(await snapshot(ORGANIZATION_A)).toEqual(beforeA);
    expect(await snapshot(ORGANIZATION_B)).toEqual(beforeB);
    expect(
      preview.filter((line) => line.includes('"outcome":"would_apply"')),
    ).toHaveLength(3);
    const output: string[] = [];
    await run(payload, true, output);
    expect(output.at(-1)).toContain('"applied":3');
    expect((await snapshot(ORGANIZATION_A)).config[0]).toMatchObject({
      issuer: sharedIssuer,
      status: 'disabled',
      issuer_claimed: false,
    });
    expect((await snapshot(ORGANIZATION_B)).config[0]).toMatchObject({
      issuer: sharedIssuer,
      status: 'active',
      issuer_claimed: true,
    });
  });

  it('does not report success when the Organization setting is absent', async () => {
    await insertConfig(ORGANIZATION_A, { issuer: 'https://rls.identity.test' });
    const state = setState('https://replacement.identity.test');
    await expect(
      runtime.$transaction((transaction) =>
        replayIdentityConfigSetInTransaction(transaction, {
          organizationId: ORGANIZATION_A,
          actorUserAccountId: ACTOR_ID,
          entryId: `sj_${ulid()}`,
          recordedAt: '2026-12-20T09:00:00.000001Z',
          ...state,
        }),
      ),
    ).rejects.toThrow('Organization context is not set');
  });
});
