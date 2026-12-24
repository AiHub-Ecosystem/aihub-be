import type { Pool } from 'pg';
import { ulid } from 'ulid';

import { effectiveScopes } from '@/modules/identity/api-keys/application/authentication/api-key-authenticator';
import { generateOrganizationApiKey } from '@/modules/identity/api-keys/application/organization-api-key-generator';
import { PostgresApiKeyRepository } from '@/modules/identity/api-keys/infrastructure/postgres-api-key.repository';
import type { SetOrganizationTermsInput } from '@/modules/identity/organizations/application/organization-terms.port';
import { PostgresOrganizationTermsRepository } from '@/modules/identity/organizations/infrastructure/postgres-organization-terms.repository';
import {
  type IdentityFixtureClient,
  createPostgresIdentityClient,
} from '@/modules/identity/shared/infrastructure/postgres/postgres-identity.client';

import { createTestPool, resetIdentityTables } from '../../shared/database';

let pool: Pool;
let client: IdentityFixtureClient;
let repository: PostgresOrganizationTermsRepository;
let apiKeys: PostgresApiKeyRepository;
let organizationId: string;
let operatorId: string;
let keyHash: string;

beforeAll(() => {
  pool = createTestPool();
  client = createPostgresIdentityClient(
    (pool.options as { connectionString?: string }).connectionString ?? '',
  );
  repository = new PostgresOrganizationTermsRepository(client);
  apiKeys = new PostgresApiKeyRepository(client, client);
});

afterAll(async () => {
  await client.close();
  await pool.end();
});

async function seedOrganization(): Promise<string> {
  const id = `org_${ulid()}`;
  await pool.query(
    `INSERT INTO organizations
       (id, name, entitlements, rate_limit_rpm, max_concurrent,
        monthly_request_quota, hard_stop_on_quota)
     VALUES ($1, 'Acme', ARRAY['writing', 'speaking'], 60, 5, 0, true)`,
    [id],
  );
  return id;
}

async function seedAccount(username: string, status: string): Promise<string> {
  const id = `usr_${ulid()}`;
  await pool.query(
    `INSERT INTO user_accounts (id, username, status, created_at, updated_at)
     VALUES ($1, $2, $3, now(), now())`,
    [id, username, status],
  );
  return id;
}

beforeEach(async () => {
  await resetIdentityTables(pool);
  organizationId = await seedOrganization();
  operatorId = await seedAccount('aihub-ops-alice', 'active');
  await seedAccount('aihub-ops-disabled', 'disabled');
  const key = generateOrganizationApiKey();
  keyHash = key.hash;
  await pool.query(
    `INSERT INTO api_keys
       (id, organization_id, key_hash, key_prefix, name, scopes,
        allowed_environments, status)
     VALUES ($1, $2, decode($3, 'hex'), $4, 'Prod backend',
             ARRAY['writing.grade', 'speaking.grade'], ARRAY['production'],
             'active')`,
    [key.id, organizationId, key.hash, key.prefix],
  );
});

async function setTerms(overrides: Partial<SetOrganizationTermsInput>) {
  return repository.setTerms({
    organizationId,
    actorUsername: 'aihub-ops-alice',
    terms: {},
    requestId: `req_${ulid()}`,
    occurredAt: new Date(),
    ...overrides,
  });
}

async function projection() {
  const record = await apiKeys.findByHash(keyHash);
  if (record === null) throw new Error('the seeded key must exist');
  return record;
}

async function rows(sql: string): Promise<unknown[]> {
  return (await pool.query<Record<string, unknown>>(sql)).rows;
}

const ORGANIZATIONS = 'SELECT * FROM organizations ORDER BY id';
const KEYS = 'SELECT id, scopes, status, revoked_at FROM api_keys ORDER BY id';
const EVENTS = `SELECT organization_id, actor_user_account_id, actor_source,
    action, outcome, target_type, target_id, target_label, detail, request_id
  FROM organization_audit_events ORDER BY occurred_at, id`;

describe('Organization commercial terms against PostgreSQL', () => {
  it('changes only the named terms, for one Organization, and records their names', async () => {
    const other = await seedOrganization();
    const requestId = `req_${ulid()}`;

    await expect(
      setTerms({
        requestId,
        terms: { monthlyRequestQuota: 1000, rateLimitRpm: 60 },
      }),
    ).resolves.toEqual({
      kind: 'changed',
      changes: [{ term: 'monthly_request_quota', from: 0, to: 1000 }],
      keyHashes: [keyHash],
    });

    expect(await projection()).toMatchObject({
      entitlements: ['writing', 'speaking'],
      rateLimitRpm: 60,
      maxConcurrent: 5,
      monthlyRequestQuota: 1000,
      hardStopOnQuota: true,
    });
    expect(
      await rows(
        `SELECT monthly_request_quota FROM organizations WHERE id = '${other}'`,
      ),
    ).toEqual([{ monthly_request_quota: 0 }]);
    expect(await rows(EVENTS)).toEqual([
      {
        organization_id: organizationId,
        actor_user_account_id: operatorId,
        actor_source: 'self_declared_operator',
        action: 'organization.terms_changed',
        outcome: 'applied',
        target_type: 'organization',
        target_id: organizationId,
        target_label: 'Acme',
        detail: { terms: ['monthly_request_quota'] },
        request_id: requestId,
      },
    ]);
  });

  it('shows every changed term at the next key authentication', async () => {
    const terms = {
      entitlements: ['writing'],
      rateLimitRpm: 600,
      maxConcurrent: 20,
      monthlyRequestQuota: null,
      hardStopOnQuota: false,
    };
    await setTerms({ terms });

    expect(await projection()).toMatchObject(terms);
    expect(await rows(EVENTS)).toHaveLength(1);
  });

  it('narrows existing keys when an entitlement is removed and restores them when it returns', async () => {
    const keys = await rows(KEYS);
    expect(effectiveScopes(await projection())).toEqual([
      'writing.grade',
      'speaking.grade',
    ]);

    await setTerms({ terms: { entitlements: ['writing'] } });
    expect(effectiveScopes(await projection())).toEqual(['writing.grade']);

    await setTerms({ terms: { entitlements: ['speaking', 'writing'] } });
    expect(effectiveScopes(await projection())).toEqual([
      'writing.grade',
      'speaking.grade',
    ]);
    expect(await rows(KEYS)).toEqual(keys);
  });

  it('answers terms already held as unchanged, returns the keys, and records nothing', async () => {
    const before = await rows(ORGANIZATIONS);

    await expect(
      setTerms({
        terms: {
          entitlements: ['speaking', 'writing'],
          monthlyRequestQuota: 0,
        },
      }),
    ).resolves.toEqual({ kind: 'unchanged', keyHashes: [keyHash] });

    expect(await rows(ORGANIZATIONS)).toEqual(before);
    expect(await rows(EVENTS)).toEqual([]);
  });

  it.each([
    [
      'an unknown Organization',
      { organizationId: 'org_missing' },
      'organization_not_found',
    ],
    ['an unknown actor', { actorUsername: 'nobody-here' }, 'actor_invalid'],
    [
      'a disabled actor',
      { actorUsername: 'aihub-ops-disabled' },
      'actor_invalid',
    ],
  ])('refuses %s and writes nothing', async (_, overrides, kind) => {
    const before = await rows(ORGANIZATIONS);

    await expect(
      setTerms({ terms: { monthlyRequestQuota: 1000 }, ...overrides }),
    ).resolves.toEqual({ kind });

    expect(await rows(ORGANIZATIONS)).toEqual(before);
    expect(await rows(EVENTS)).toEqual([]);
  });

  it('serializes concurrent changes, so each event records what it really changed', async () => {
    const results = await Promise.all([
      setTerms({ terms: { monthlyRequestQuota: 500 } }),
      setTerms({ terms: { monthlyRequestQuota: 500 } }),
    ]);

    expect(results.map((result) => result.kind).sort()).toEqual([
      'changed',
      'unchanged',
    ]);
    expect(await rows(EVENTS)).toHaveLength(1);
  });

  it('keeps the terms when the audit event cannot be written', async () => {
    const before = await rows(ORGANIZATIONS);

    // `request_id` is NOT NULL, so the insert fails after the update ran.
    await expect(
      setTerms({
        terms: { monthlyRequestQuota: 1000 },
        requestId: null as unknown as string,
      }),
    ).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });

    expect(await rows(ORGANIZATIONS)).toEqual(before);
    expect(await rows(EVENTS)).toEqual([]);
  });
});
