import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from 'pg';
import { ulid } from 'ulid';

import { runSecurityJournalReapplyCommand } from '@/cli/commands/restore/security-journal-reapply';
import { TEST_RSA_2048_MODULUS } from '@/modules/identity/testing/jwks-key-provider.spec-support';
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

async function organization(status = 'active'): Promise<string> {
  const id = `org_reapply_e2e_${ulid()}`;
  await pool.query(
    'INSERT INTO organizations (id, name, status) VALUES ($1, $1, $2)',
    [id, status],
  );
  return id;
}

async function account(username: string, status = 'active'): Promise<string> {
  const id = `usr_${ulid()}`;
  await pool.query(
    `INSERT INTO user_accounts (id, username, status, created_at, updated_at)
     VALUES ($1, $2, $3, clock_timestamp(), clock_timestamp())`,
    [id, username, status],
  );
  return id;
}

async function membership(
  organizationId: string,
  userId: string,
  role: string,
  status = 'active',
): Promise<void> {
  await pool.query(
    `INSERT INTO organization_members (organization_id, user_account_id, role, status)
     VALUES ($1, $2, $3, $4)`,
    [organizationId, userId, role, status],
  );
}

function payloadLine(
  id: string,
  act: string,
  organizationId: string,
  state: Record<string, unknown>,
  userAccountId: string | null = null,
  index = 1,
): string {
  return JSON.stringify({
    database: 'aihub',
    id: `sj_${id}`,
    act,
    organization_id: organizationId,
    user_account_id: userAccountId,
    recorded_at: `2026-12-20T09:00:00.${String(index).padStart(6, '0')}Z`,
    state,
  });
}

async function run(
  payload: string,
  apply: boolean,
  lines: string[],
  actor: string,
): Promise<void> {
  const directory = mkdtempSync(join(tmpdir(), 'security-journal-e2e-'));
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
      client: runtime,
      env: { AIHUB_RESTORE_FENCE_MARKER: fence },
      emit: (line) => lines.push(line),
    });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

async function snapshot(organizationIds: readonly string[]) {
  const orgs = await pool.query(
    'SELECT id, status FROM organizations WHERE id = ANY($1::text[]) ORDER BY id',
    [organizationIds],
  );
  const members = await pool.query(
    `SELECT organization_id, user_account_id, role, status FROM organization_members
     WHERE organization_id = ANY($1::text[]) ORDER BY organization_id, user_account_id`,
    [organizationIds],
  );
  const keys = await pool.query<{ id: string; status: string }>(
    `SELECT id, organization_id, status, revoked_at FROM api_keys
     WHERE organization_id = ANY($1::text[]) ORDER BY id`,
    [organizationIds],
  );
  const identity = await pool.query(
    `SELECT organization_id, issuer, public_keys_jwks, status, revision, jwks_cache_version, issuer_claimed
     FROM organization_identity_configs WHERE organization_id = ANY($1::text[]) ORDER BY organization_id`,
    [organizationIds],
  );
  const embeds = await pool.query(
    `SELECT organization_id, embed_id, environment, origins FROM writing_embed_configs
     WHERE organization_id = ANY($1::text[]) ORDER BY organization_id`,
    [organizationIds],
  );
  const audits = await pool.query(
    `SELECT organization_id, action, detail FROM organization_audit_events
     WHERE organization_id = ANY($1::text[]) ORDER BY organization_id, occurred_at, id`,
    [organizationIds],
  );
  const journal = await pool.query(
    `SELECT id, act, organization_id, user_account_id, state, shipped_at FROM security_journal
     WHERE organization_id = ANY($1::text[]) ORDER BY id`,
    [organizationIds],
  );
  return {
    orgs: orgs.rows,
    members: members.rows,
    keys: keys.rows,
    identity: identity.rows,
    embeds: embeds.rows,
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
});

afterAll(async () => {
  await runtime.close();
  const admin = new Client({ connectionString: adminDatabaseUrl() });
  await admin.connect();
  try {
    await dropTenantIsolationTestRoles(admin);
  } finally {
    await admin.end();
    await pool.end();
  }
});

it('previews, applies each Organization act, and holds the completed stream on the second run', async () => {
  const actor = `e2e-${ulid().slice(0, 20).toLowerCase()}`;
  await account(actor);
  const orgs = await Promise.all(
    Array.from({ length: 10 }, () => organization()),
  );
  const requiredOrg = (index: number): string => {
    const id = orgs[index];
    if (id === undefined) throw new Error('failed to seed E2E Organizations');
    return id;
  };
  const keyOrg = requiredOrg(0);
  const removeOrg = requiredOrg(1);
  const demoteOrg = requiredOrg(2);
  const transferOrg = requiredOrg(3);
  const suspendedOrg = requiredOrg(4);
  const restoredOrg = requiredOrg(5);
  const configOrg = requiredOrg(6);
  const releaseOrg = requiredOrg(7);
  const embedOrg = requiredOrg(8);
  const liftOrg = requiredOrg(9);
  await pool.query(
    "UPDATE organizations SET status = 'suspended' WHERE id = $1",
    [restoredOrg],
  );
  const removedUser = await account('reapply-e2e-removed');
  const demotedUser = await account('reapply-e2e-demoted');
  const oldOwner = await account('reapply-e2e-old-owner');
  const newOwner = await account('reapply-e2e-new-owner');
  const promotedUser = await account('reapply-e2e-promoted');
  const reactivatedUser = await account('reapply-e2e-reactivated');
  await membership(removeOrg, removedUser, 'member');
  await membership(demoteOrg, demotedUser, 'admin');
  await membership(transferOrg, oldOwner, 'owner');
  await membership(transferOrg, newOwner, 'member');
  await membership(liftOrg, promotedUser, 'member');
  await membership(liftOrg, reactivatedUser, 'member', 'disabled');

  const revokedId = `ak_${ulid()}`;
  const rotatedId = `ak_${ulid()}`;
  for (const [id, organizationId] of [
    [revokedId, keyOrg],
    [rotatedId, keyOrg],
  ]) {
    await pool.query(
      `INSERT INTO api_keys (id, organization_id, key_hash, key_prefix, name, status)
       VALUES ($1, $2, decode($3, 'hex'), 'aik_live', $1, 'active')`,
      [id, organizationId, id === revokedId ? 'a'.repeat(64) : 'b'.repeat(64)],
    );
  }
  const oldIssuer = 'https://e2e-config.identity.test';
  await pool.query(
    `INSERT INTO organization_identity_configs
       (organization_id, issuer, jwks_url, public_keys_jwks, allowed_algorithms,
        max_assertion_ttl_seconds, status, revision, jwks_cache_version, issuer_claimed)
     VALUES ($1, $2, $3, NULL, ARRAY['RS256'], 300, 'disabled', 4, 8, false),
            ($4, 'https://e2e-release.identity.test', 'https://e2e-release.identity.test/jwks', NULL,
             ARRAY['RS256'], 300, 'active', 2, 5, true)`,
    [configOrg, oldIssuer, `${oldIssuer}/jwks`, releaseOrg],
  );
  const embedId = `emb_${ulid()}`;
  const removedOrigin = 'https://remove.e2e.test';
  const keptOrigin = 'https://keep.e2e.test';
  await pool.query(
    `INSERT INTO writing_embed_configs (embed_id, organization_id, environment, origins)
     VALUES ($1, $2, 'production', $3::text[])`,
    [embedId, embedOrg, [removedOrigin, keptOrigin]],
  );

  const key = {
    kty: 'RSA',
    n: TEST_RSA_2048_MODULUS,
    e: 'AQAB',
    kid: 'e2e-key',
  };
  const records = [
    payloadLine(
      ulid(),
      'api_key.revoked',
      keyOrg,
      { apiKeyId: revokedId },
      null,
      1,
    ),
    payloadLine(
      ulid(),
      'api_key.rotated',
      keyOrg,
      { apiKeyId: rotatedId, replacementId: `ak_${ulid()}` },
      null,
      2,
    ),
    payloadLine(
      ulid(),
      'membership.removed',
      removeOrg,
      { role: 'member' },
      removedUser,
      3,
    ),
    payloadLine(
      ulid(),
      'membership.role_demoted',
      demoteOrg,
      { fromRole: 'admin', toRole: 'member' },
      demotedUser,
      4,
    ),
    payloadLine(
      ulid(),
      'membership.ownership_transferred',
      transferOrg,
      { previousOwnerId: oldOwner, newOwnerId: newOwner },
      null,
      5,
    ),
    payloadLine(
      ulid(),
      'membership.role_promoted',
      liftOrg,
      { fromRole: 'member', toRole: 'admin' },
      promotedUser,
      6,
    ),
    payloadLine(
      ulid(),
      'membership.reactivated',
      liftOrg,
      { role: 'member' },
      reactivatedUser,
      7,
    ),
    payloadLine(ulid(), 'organization.suspended', suspendedOrg, {}, null, 8),
    payloadLine(ulid(), 'organization.restored', restoredOrg, {}, null, 9),
    payloadLine(
      ulid(),
      'organization.identity_config_set',
      configOrg,
      {
        issuer: 'https://e2e-new.identity.test',
        jwksUrl: null,
        publicKeysJwks: { keys: [key] },
        allowedAlgorithms: ['RS256'],
        maxAssertionTtlSeconds: 300,
        status: 'active',
        revision: '20',
        jwksCacheVersion: '22',
      },
      null,
      10,
    ),
    payloadLine(
      ulid(),
      'organization.identity_issuer_released',
      releaseOrg,
      {
        issuer: 'https://e2e-release.identity.test',
        revision: '1',
        jwksCacheVersion: '1',
      },
      null,
      11,
    ),
    payloadLine(
      ulid(),
      'writing_embed_origin.removed',
      embedOrg,
      {
        embedId,
        environment: 'production',
        origin: removedOrigin,
      },
      null,
      12,
    ),
    payloadLine(
      ulid(),
      'writing_embed_origin.added',
      liftOrg,
      {
        embedId: `emb_${ulid()}`,
        environment: 'production',
        origin: 'https://add.e2e.test',
      },
      null,
      13,
    ),
    payloadLine(
      ulid(),
      'customer_end_user.erasure_abandoned',
      liftOrg,
      {
        endUserId: 'smoke-issue-9999-99999999',
        operationId: `eue_${ulid()}`,
      },
      null,
      14,
    ),
  ];
  const payload = records.join('\n');
  const before = await snapshot(orgs);
  const preview: string[] = [];
  await run(payload, false, preview, actor);
  expect(await snapshot(orgs)).toEqual(before);
  const previewSummary = JSON.parse(preview.at(-1) ?? 'null') as Record<
    string,
    number
  >;
  expect(previewSummary['would_apply']).toBe(9);

  const output: string[] = [];
  await run(payload, true, output, actor);
  const summary = JSON.parse(output.at(-1) ?? 'null') as Record<
    string,
    unknown
  >;
  expect(summary).toEqual({
    event: 'security_journal_reapply',
    mode: 'apply',
    held: 0,
    cancelled: 0,
    nothing_to_do: 3,
    applied: 9,
    would_apply: 0,
    already_satisfied: 1,
    absent: 0,
    unresolved: 0,
    withdrawn: 1,
  });
  const after = await snapshot(orgs);
  const contacts = JSON.parse(
    output.find((line) => line.includes('security_journal_contacts')) ?? 'null',
  ) as { organizations: string[]; user_accounts: string[] };
  expect(contacts.organizations).toContain(keyOrg);
  expect(after.keys.map(({ id, status }) => [id, status])).toEqual(
    [
      [revokedId, 'revoked'],
      [rotatedId, 'revoked'],
    ].sort(([left], [right]) => String(left).localeCompare(String(right))),
  );
  expect(after.members).toEqual(
    expect.arrayContaining([
      {
        organization_id: removeOrg,
        user_account_id: removedUser,
        role: 'member',
        status: 'disabled',
      },
      {
        organization_id: demoteOrg,
        user_account_id: demotedUser,
        role: 'member',
        status: 'active',
      },
      {
        organization_id: transferOrg,
        user_account_id: oldOwner,
        role: 'admin',
        status: 'active',
      },
      {
        organization_id: transferOrg,
        user_account_id: newOwner,
        role: 'owner',
        status: 'active',
      },
      {
        organization_id: liftOrg,
        user_account_id: promotedUser,
        role: 'member',
        status: 'active',
      },
      {
        organization_id: liftOrg,
        user_account_id: reactivatedUser,
        role: 'member',
        status: 'disabled',
      },
    ]),
  );
  expect(after.orgs).toEqual(
    expect.arrayContaining([
      { id: suspendedOrg, status: 'suspended' },
      { id: restoredOrg, status: 'suspended' },
    ]),
  );
  expect(after.identity).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        organization_id: configOrg,
        issuer: 'https://e2e-new.identity.test',
        public_keys_jwks: { keys: [key] },
        status: 'active',
        revision: '1000020',
        jwks_cache_version: '1000022',
        issuer_claimed: true,
      }),
      expect.objectContaining({
        organization_id: releaseOrg,
        issuer: 'https://e2e-release.identity.test',
        status: 'disabled',
        revision: '1000002',
        jwks_cache_version: '1000005',
        issuer_claimed: false,
      }),
    ]),
  );
  expect(after.embeds).toContainEqual({
    organization_id: embedOrg,
    embed_id: embedId,
    environment: 'production',
    origins: [keptOrigin],
  });
  const withdrawn = JSON.parse(
    output.find((line) =>
      line.includes('security_journal_withdrawn_after_restore_point'),
    ) ?? 'null',
  ) as { entries: Record<string, unknown>[] };
  expect(withdrawn.entries).toHaveLength(4);
  expect(
    withdrawn.entries.some((entry) => entry['operation_id'] !== undefined),
  ).toBe(true);
  expect(
    output.some(
      (line) =>
        line.includes(`--target production`) &&
        line.includes(`org:restore --org ${restoredOrg}`),
    ),
  ).toBe(true);
  expect(
    output.some((line) =>
      line.includes(`writing:embed-origin-add --org ${liftOrg}`),
    ),
  ).toBe(true);
  const second: string[] = [];
  await run(payload, true, second, actor);
  expect(await snapshot(orgs)).toEqual(after);
  expect(JSON.parse(second.at(-1) ?? 'null')).toEqual({
    event: 'security_journal_reapply',
    mode: 'apply',
    held: records.length,
    cancelled: 0,
    nothing_to_do: 0,
    applied: 0,
    would_apply: 0,
    already_satisfied: 0,
    absent: 0,
    unresolved: 0,
    withdrawn: 0,
  });
});
