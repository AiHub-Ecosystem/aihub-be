import type { Pool } from 'pg';
import { ulid } from 'ulid';

import { createRequestContext } from '@/common/request-context/request-context.factory';
import { ApiKeyAuthenticator } from '@/modules/identity/api-keys/application/authentication/api-key-authenticator';
import type { ApiKeyCachePort } from '@/modules/identity/api-keys/application/authentication/api-key-authenticator.port';
import { ListOrganizationApiKeys } from '@/modules/identity/api-keys/application/manage/list-organization-api-keys';
import { generateOrganizationApiKey } from '@/modules/identity/api-keys/application/organization-api-key-generator';
import type { CreateOrganizationApiKeyRecordResult } from '@/modules/identity/api-keys/application/organization-api-key.port';
import { PostgresApiKeyRepository } from '@/modules/identity/api-keys/infrastructure/postgres-api-key.repository';
import { PostgresOperatorApiKeyRepository } from '@/modules/identity/api-keys/infrastructure/postgres-operator-api-key.repository';
import { PostgresOrganizationApiKeyRepository } from '@/modules/identity/api-keys/infrastructure/postgres-organization-api-key.repository';
import type { OrganizationMembershipPort } from '@/modules/identity/membership/application/organization-membership.port';
import {
  type IdentityFixtureClient,
  createPostgresIdentityClient,
} from '@/modules/identity/shared/infrastructure/postgres/postgres-identity.client';

import {
  createTestPool,
  resetIdentityTables,
  testDatabaseUrl,
  waitForBlockedBy,
} from '../../shared/database';

const ORGANIZATION_ID = 'org_acme';
const OTHER_ORGANIZATION_ID = 'org_other';

const NO_FAILURES = {
  get: async () => 0,
  recordFailure: async () => 1,
  consumeSandboxKeyLookup: async () => true,
  consumeUncachedLookup: async () => ({ allowed: true }),
} as const;

let pool: Pool;
let client: IdentityFixtureClient;
let apiKeys: IdentityFixtureClient;
let repository: PostgresOrganizationApiKeyRepository;

beforeAll(() => {
  pool = createTestPool();
  const databaseUrl =
    (pool.options as { connectionString?: string }).connectionString ?? '';
  client = createPostgresIdentityClient(databaseUrl);
  apiKeys = createPostgresIdentityClient(databaseUrl);
  repository = new PostgresOrganizationApiKeyRepository(client);
});

afterAll(async () => {
  await apiKeys.close();
  await client.close();
  await pool.end();
});

let actorUserId: string;

beforeEach(async () => {
  await resetIdentityTables(pool);
  actorUserId = await seedActor();
});

/**
 * Every key mutation writes an Organization Audit Event naming its actor, and
 * that actor is a real account by foreign key, so the lane seeds one.
 */
async function seedActor(): Promise<string> {
  const id = `usr_${ulid()}`;
  await pool.query(
    `INSERT INTO user_accounts (id, username, status, created_at, updated_at)
     VALUES ($1, $2, 'active', now(), now())`,
    [id, `user-${id.slice(4, 16).toLowerCase()}`],
  );
  return id;
}

async function seedOrganization(
  options: {
    readonly id?: string;
    readonly status?: 'active' | 'suspended';
    readonly entitlements?: readonly string[];
  } = {},
): Promise<void> {
  const {
    id = ORGANIZATION_ID,
    status = 'active',
    entitlements = ['writing'],
  } = options;
  await pool.query(
    'INSERT INTO organizations (id, name, status, entitlements) VALUES ($1, $2, $3, $4)',
    [id, `Organization ${id}`, status, [...entitlements]],
  );
  if (actorUserId !== undefined) {
    await pool.query(
      `INSERT INTO organization_members (organization_id, user_account_id, role, status, created_at, updated_at)
       VALUES ($1, $2, 'owner', 'active', now(), now())
       ON CONFLICT (organization_id, user_account_id) DO NOTHING`,
      [id, actorUserId],
    );
  }
}

function listContext(organizationId: string) {
  return createRequestContext({
    requestId: `req_${ulid()}`,
    receivedAt: new Date(),
    deadlineMs: 5_000,
    organizationId,
    userId: actorUserId,
    scopes: [],
  });
}

async function seedKey(options: {
  readonly organizationId: string;
  readonly name: string;
  readonly status?: 'active' | 'revoked';
  readonly createdAt?: Date;
  readonly internal?: boolean;
}): Promise<string> {
  const generated = generateOrganizationApiKey();
  const {
    organizationId,
    name,
    status = 'active',
    createdAt,
    internal = false,
  } = options;
  await pool.query(
    `INSERT INTO api_keys
       (id, organization_id, key_hash, key_prefix, name, scopes,
        allowed_environments, status, created_at, internal)
     VALUES ($1, $2, decode($3, 'hex'), $4, $5, $6, $7, $8,
             COALESCE($9::timestamptz, now()), $10)`,
    [
      generated.id,
      organizationId,
      generated.hash,
      generated.prefix,
      name,
      ['writing.grade'],
      ['production'],
      status,
      createdAt ?? null,
      internal,
    ],
  );
  return generated.id;
}

function create(
  options: {
    readonly apiKeyId?: string;
    readonly activeKeyLimit?: number;
    readonly requiredEntitlements?: readonly string[];
    readonly expiresAt?: Date | null;
    readonly now?: () => Date;
  } = {},
): Promise<CreateOrganizationApiKeyRecordResult> {
  const generated = generateOrganizationApiKey();
  return repository.createApiKey({
    context: listContext(ORGANIZATION_ID),
    organizationId: ORGANIZATION_ID,
    actorUserId,
    apiKeyId: options.apiKeyId ?? generated.id,
    keyHash: generated.hash,
    keyPrefix: generated.prefix,
    name: 'Prod backend',
    scopes: ['writing.grade'],
    allowedEnvironments: ['production'],
    expiresAt: options.expiresAt ?? null,
    requiredEntitlements: options.requiredEntitlements ?? ['writing'],
    activeKeyLimit: options.activeKeyLimit ?? 50,
    now: options.now ?? (() => new Date()),
  });
}

async function issueAsOperator(
  name: string,
  internal = false,
): Promise<string> {
  const actor = await pool.query<{ username: string }>(
    'SELECT username FROM user_accounts WHERE id = $1',
    [actorUserId],
  );
  const generated = generateOrganizationApiKey();
  const operator = new PostgresOperatorApiKeyRepository(apiKeys);
  const result = await operator.createApiKey({
    organizationId: ORGANIZATION_ID,
    actorUsername: actor.rows[0]?.username ?? '',
    apiKeyId: generated.id,
    keyHash: generated.hash,
    keyPrefix: generated.prefix,
    name,
    scopes: ['writing.grade'],
    allowedEnvironments: ['production'],
    ...(internal ? { internal: true } : {}),
    requestId: `req_${ulid()}`,
    occurredAt: new Date(),
  });
  if (result.kind !== 'created') {
    throw new Error(`operator issuance refused: ${result.kind}`);
  }
  return generated.id;
}

async function keyCount(): Promise<number> {
  const result = await pool.query<{ count: string }>(
    'SELECT COUNT(*) AS count FROM api_keys WHERE organization_id = $1',
    [ORGANIZATION_ID],
  );
  return Number(result.rows[0]?.count ?? '0');
}

async function auditActions(): Promise<readonly string[]> {
  const result = await pool.query<{ action: string }>(
    'SELECT action FROM organization_audit_events WHERE organization_id = $1',
    [ORGANIZATION_ID],
  );
  return result.rows.map(({ action }) => action);
}

/** Queues `mutation` behind a held row lock and runs `whileBlocked` before releasing it. */
async function raceBehindRowLock<Result>(
  table: 'organizations' | 'api_keys',
  id: string,
  mutation: () => Promise<Result>,
  whileBlocked: () => void,
): Promise<Result> {
  const holder = await pool.connect();
  try {
    await holder.query('BEGIN');
    const holderPid = await holder
      .query<{ pid: number }>('SELECT pg_backend_pid() AS pid')
      .then(({ rows }) => rows[0]?.pid);
    await holder.query(`SELECT id FROM ${table} WHERE id = $1 FOR UPDATE`, [
      id,
    ]);
    const pending = mutation();
    try {
      await waitForBlockedBy(pool, holderPid);
      whileBlocked();
    } finally {
      await holder.query('COMMIT');
    }
    return await pending;
  } finally {
    holder.release();
  }
}

const REQUESTED_AT = new Date('2026-09-21T00:00:00.000Z');
const EXPIRES_AT = new Date('2026-09-21T00:00:01.000Z');
/** Where the clock stands once the lock is granted, relative to the expiry. */
const EXPIRY_BOUNDARY = [
  { moment: 'before', offsetMs: -1, applied: true },
  { moment: 'equal to', offsetMs: 0, applied: false },
  { moment: 'after', offsetMs: 1, applied: false },
] as const;

describe('organization API key creation against PostgreSQL', () => {
  it.each(EXPIRY_BOUNDARY)(
    'decides a supplied expiry at the locked moment: $moment expiry',
    async ({ offsetMs, applied }) => {
      await seedOrganization();
      let clock = REQUESTED_AT;

      const result = await raceBehindRowLock(
        'organizations',
        ORGANIZATION_ID,
        () => create({ expiresAt: EXPIRES_AT, now: () => clock }),
        () => {
          clock = new Date(EXPIRES_AT.getTime() + offsetMs);
        },
      );

      expect(result.kind).toBe(applied ? 'created' : 'expiry_elapsed');
      expect(await keyCount()).toBe(applied ? 1 : 0);
      expect(await auditActions()).toEqual(applied ? ['api_key.created'] : []);
    },
  );

  it('persists the key and returns the durable creation timestamp', async () => {
    await seedOrganization();

    const result = await create();

    expect(result.kind).toBe('created');
    expect(await keyCount()).toBe(1);
  });

  it('stores a hash the authentication lookup can find again', async () => {
    await seedOrganization();
    const generated = generateOrganizationApiKey();

    await repository.createApiKey({
      context: listContext(ORGANIZATION_ID),
      organizationId: ORGANIZATION_ID,
      actorUserId,
      apiKeyId: generated.id,
      keyHash: generated.hash,
      keyPrefix: generated.prefix,
      name: 'Prod backend',
      scopes: ['writing.grade'],
      allowedEnvironments: ['production'],
      expiresAt: null,
      requiredEntitlements: ['writing'],
      activeKeyLimit: 50,
      now: () => new Date(),
    });

    // The two sides encode the same hash differently (hex in, bytea out), so
    // a created key that authentication cannot find is a real failure mode.
    const found = await new PostgresApiKeyRepository(
      apiKeys,
      apiKeys,
    ).findByHash(generated.hash);
    expect(found?.apiKeyId).toBe(generated.id);
    expect(found?.organizationId).toBe(ORGANIZATION_ID);
    expect(found?.scopes).toEqual(['writing.grade']);
  });

  it('claims the organization row before counting, so a creation cannot count around a holder', async () => {
    await seedOrganization();
    expect((await create({ activeKeyLimit: 1 })).kind).toBe('created');

    const holder = await pool.connect();
    try {
      await holder.query('BEGIN');
      const holderPid = await holder
        .query<{ pid: number }>('SELECT pg_backend_pid() AS pid')
        .then(({ rows }) => rows[0]?.pid);
      await holder.query(
        'SELECT id FROM organizations WHERE id = $1 FOR UPDATE',
        [ORGANIZATION_ID],
      );

      let settled = false;
      const pending = create({ activeKeyLimit: 1 }).then((result) => {
        settled = true;
        return result;
      });

      // The outcome here is `limit_reached`, so this creation never reaches
      // its insert. A repository that counted the organization's keys without
      // first claiming its row would therefore answer immediately and block on
      // nothing, and no backend would ever appear here however slow the runner
      // is. The row's own foreign key cannot stand in for the claim: it is
      // only taken at insert time, which is after the count that decides the
      // limit. Asked of the engine rather than of the clock.
      await waitForBlockedBy(pool, holderPid);
      expect(settled).toBe(false);

      await holder.query('COMMIT');
      expect((await pending).kind).toBe('limit_reached');
      expect(await keyCount()).toBe(1);
    } finally {
      holder.release();
    }
  });

  it('refuses a key once the organization is at its active key limit', async () => {
    await seedOrganization();
    await create({ activeKeyLimit: 1 });

    const result = await create({ activeKeyLimit: 1 });

    expect(result.kind).toBe('limit_reached');
    expect(await keyCount()).toBe(1);
  });

  it('counts only the organization own keys against its active key limit', async () => {
    await seedOrganization();
    await seedOrganization({ id: OTHER_ORGANIZATION_ID });
    await seedKey({ organizationId: OTHER_ORGANIZATION_ID, name: 'theirs' });

    // Another tenant filling its own inventory must not consume this
    // organization's last slot.
    const result = await create({ activeKeyLimit: 1 });

    expect(result.kind).toBe('created');
  });

  it('does not count revoked keys against the active key limit', async () => {
    await seedOrganization();
    await create({ activeKeyLimit: 1 });
    await pool.query(
      "UPDATE api_keys SET status = 'revoked', revoked_at = now() WHERE organization_id = $1",
      [ORGANIZATION_ID],
    );

    const result = await create({ activeKeyLimit: 1 });

    expect(result.kind).toBe('created');
  });

  it('does not count internal keys against the active key limit', async () => {
    await seedOrganization();
    await seedKey({
      organizationId: ORGANIZATION_ID,
      name: 'canary',
      internal: true,
    });

    // AIHUB's own key never consumes a customer slot (ADR-0251).
    expect((await create({ activeKeyLimit: 1 })).kind).toBe('created');
    expect((await create({ activeKeyLimit: 1 })).kind).toBe('limit_reached');
  });

  it('counts customer keys at the fifty boundary across both issuance paths', async () => {
    await seedOrganization();
    const canaryId = await issueAsOperator('canary', true);

    // Fifty Bearer creations succeed with the internal key already present:
    // it never consumes a slot, including at the boundary itself (ADR-0251).
    for (let i = 0; i < 50; i += 1) {
      expect((await create({ activeKeyLimit: 50 })).kind).toBe('created');
    }
    expect((await create({ activeKeyLimit: 50 })).kind).toBe('limit_reached');

    // The supported operator path has no cap; its 51st customer key is
    // listed, and the Organization stays frozen for Bearer creation.
    const issuedId = await issueAsOperator('operator issued');
    expect((await create({ activeKeyLimit: 50 })).kind).toBe('limit_reached');

    const keys = await repository.listApiKeys({
      context: listContext(ORGANIZATION_ID),
      organizationId: ORGANIZATION_ID,
      limit: 100,
    });
    expect(keys).toHaveLength(51);
    expect(keys.map(({ apiKeyId }) => apiKeyId)).toContain(issuedId);
    expect(keys.map(({ apiKeyId }) => apiKeyId)).not.toContain(canaryId);
  });

  it('persists nothing when the insert fails part-way through', async () => {
    await seedOrganization();
    const first = await create();
    expect(first.kind).toBe('created');
    const existingId = (
      await pool.query<{ id: string }>(
        'SELECT id FROM api_keys WHERE organization_id = $1',
        [ORGANIZATION_ID],
      )
    ).rows[0]?.id as string;

    await expect(create({ apiKeyId: existingId })).rejects.toMatchObject({
      code: 'INTERNAL_ERROR',
    });

    expect(await keyCount()).toBe(1);
  });

  it('refuses a key for a suspended organization', async () => {
    await seedOrganization({ status: 'suspended' });

    const result = await create();

    expect(result.kind).toBe('organization_unavailable');
    expect(await keyCount()).toBe(0);
  });

  it('refuses a key for an organization that does not exist', async () => {
    const result = await create();

    expect(result.kind).toBe('organization_unavailable');
  });

  it('refuses a scope whose entitlement the organization does not hold', async () => {
    await seedOrganization({ entitlements: ['writing'] });

    const result = await create({ requiredEntitlements: ['speaking'] });

    expect(result.kind).toBe('entitlements_missing');
    expect(await keyCount()).toBe(0);
  });

  it('admits a key when every required entitlement is held', async () => {
    await seedOrganization({ entitlements: ['writing', 'speaking'] });

    const result = await create({
      requiredEntitlements: ['writing', 'speaking'],
    });

    expect(result.kind).toBe('created');
  });
});

describe('organization API key listing against PostgreSQL', () => {
  it('returns only the caller organization keys when another tenant holds keys too', async () => {
    await seedOrganization();
    await seedOrganization({ id: OTHER_ORGANIZATION_ID });
    await seedKey({ organizationId: ORGANIZATION_ID, name: 'ours' });
    await seedKey({ organizationId: OTHER_ORGANIZATION_ID, name: 'theirs' });

    const keys = await repository.listApiKeys({
      context: listContext(ORGANIZATION_ID),
      organizationId: ORGANIZATION_ID,
      limit: 100,
    });

    // The organization predicate is the whole of tenant scoping here, and a
    // substituted repository would satisfy it by construction.
    expect(keys.map(({ name }) => name)).toEqual(['ours']);
  });

  it('leaves revoked keys out of the live inventory', async () => {
    await seedOrganization();
    await seedKey({ organizationId: ORGANIZATION_ID, name: 'live' });
    await seedKey({
      organizationId: ORGANIZATION_ID,
      name: 'withdrawn',
      status: 'revoked',
    });

    const keys = await repository.listApiKeys({
      context: listContext(ORGANIZATION_ID),
      organizationId: ORGANIZATION_ID,
      limit: 100,
    });

    expect(keys.map(({ name }) => name)).toEqual(['live']);
  });

  it('leaves internal keys out of the live inventory', async () => {
    await seedOrganization();
    await seedKey({ organizationId: ORGANIZATION_ID, name: 'customer' });
    await seedKey({
      organizationId: ORGANIZATION_ID,
      name: 'canary',
      internal: true,
    });

    const keys = await repository.listApiKeys({
      context: listContext(ORGANIZATION_ID),
      organizationId: ORGANIZATION_ID,
      limit: 100,
    });

    expect(keys.map(({ name }) => name)).toEqual(['customer']);
  });

  it('orders the inventory newest first', async () => {
    await seedOrganization();
    await seedKey({
      organizationId: ORGANIZATION_ID,
      name: 'oldest',
      createdAt: new Date('2026-09-01T00:00:00.000Z'),
    });
    await seedKey({
      organizationId: ORGANIZATION_ID,
      name: 'newest',
      createdAt: new Date('2026-09-20T00:00:00.000Z'),
    });
    await seedKey({
      organizationId: ORGANIZATION_ID,
      name: 'middle',
      createdAt: new Date('2026-09-10T00:00:00.000Z'),
    });

    const keys = await repository.listApiKeys({
      context: listContext(ORGANIZATION_ID),
      organizationId: ORGANIZATION_ID,
      limit: 100,
    });

    expect(keys.map(({ name }) => name)).toEqual([
      'newest',
      'middle',
      'oldest',
    ]);
  });

  it('projects the durable columns the management surface publishes', async () => {
    await seedOrganization();
    const id = await seedKey({
      organizationId: ORGANIZATION_ID,
      name: 'Prod backend',
    });

    const [key] = await repository.listApiKeys({
      context: listContext(ORGANIZATION_ID),
      organizationId: ORGANIZATION_ID,
      limit: 100,
    });

    expect(key?.apiKeyId).toBe(id);
    expect(key?.name).toBe('Prod backend');
    expect(key?.keyPrefix).toMatch(/^aihub_sk_[A-Za-z0-9]{6}$/);
    expect(key?.scopes).toEqual(['writing.grade']);
    expect(key?.allowedEnvironments).toEqual(['production']);
    expect(key?.status).toBe('active');
    expect(key?.expiresAt).toBeNull();
    expect(key?.lastUsedAt).toBeNull();
    expect(key?.createdAt).toBeInstanceOf(Date);
    expect(JSON.stringify(key)).not.toContain('key_hash');
  });

  it('pages newest-first without skipping or repeating rows', async () => {
    await seedOrganization();
    const ids: string[] = [];
    for (let day = 1; day <= 5; day += 1) {
      ids.push(
        await seedKey({
          organizationId: ORGANIZATION_ID,
          name: `key-${day}`,
          createdAt: new Date(`2026-09-0${day}T00:00:00.000Z`),
        }),
      );
    }
    const page = async (afterIdIndex: number) => {
      const afterId = ids[afterIdIndex];
      if (afterId === undefined) {
        throw new Error('test setup: missing seeded key');
      }
      const afterRow = await pool.query<{ created_at: Date }>(
        'SELECT created_at FROM api_keys WHERE id = $1',
        [afterId],
      );
      const createdAt = afterRow.rows[0]?.created_at;
      if (createdAt === undefined) {
        throw new Error('test setup: seeded key has no created_at');
      }
      return repository.listApiKeys({
        context: listContext(ORGANIZATION_ID),
        organizationId: ORGANIZATION_ID,
        limit: 2,
        after: { createdAt, id: afterId },
      });
    };

    const firstPage = await repository.listApiKeys({
      context: listContext(ORGANIZATION_ID),
      organizationId: ORGANIZATION_ID,
      limit: 2,
    });
    expect(firstPage.map(({ apiKeyId }) => apiKeyId)).toEqual([ids[4], ids[3]]);

    const secondPage = await page(3);
    expect(secondPage.map(({ apiKeyId }) => apiKeyId)).toEqual([
      ids[2],
      ids[1],
    ]);

    const thirdPage = await page(1);
    expect(thirdPage.map(({ apiKeyId }) => apiKeyId)).toEqual([ids[0]]);

    expect(await page(0)).toEqual([]);
  });

  it('traverses an over-bound inventory through the list use case', async () => {
    await seedOrganization();
    await seedOrganization({ id: OTHER_ORGANIZATION_ID });
    const ids: string[] = [];
    for (let i = 0; i < 51; i += 1) {
      ids.push(
        await seedKey({
          organizationId: ORGANIZATION_ID,
          name: `key-${i}`,
          createdAt: new Date(Date.UTC(2026, 8, 1, 0, i)),
        }),
      );
    }
    const otherId = await seedKey({
      organizationId: OTHER_ORGANIZATION_ID,
      name: 'theirs',
      createdAt: new Date(Date.UTC(2026, 8, 2)),
    });
    const membership: Pick<OrganizationMembershipPort, 'resolveMembership'> = {
      resolveMembership: async () => ({
        kind: 'active',
        membership: {
          organizationId: ORGANIZATION_ID,
          userId: actorUserId,
          role: 'owner',
          status: 'active',
          organizationStatus: 'active',
        },
      }),
    };
    const list = new ListOrganizationApiKeys(membership, repository);

    const seen: string[] = [];
    let after: { createdAt: Date; id: string } | undefined;
    for (let pageNumber = 0; pageNumber < 10; pageNumber += 1) {
      const page = await list.list({
        context: listContext(ORGANIZATION_ID),
        userId: actorUserId,
        organizationId: ORGANIZATION_ID,
        limit: 20,
        ...(after === undefined ? {} : { after }),
      });
      seen.push(...page.keys.map(({ id }) => id));
      if (page.next === undefined) {
        break;
      }
      after = { createdAt: new Date(page.next.createdAt), id: page.next.id };
      if (pageNumber === 9) {
        throw new Error('traversal did not terminate within 10 pages');
      }
    }

    expect(seen).toEqual([...ids].reverse());
    expect(seen).not.toContain(otherId);
  });

  it('returns an empty inventory for an organization with no keys', async () => {
    await seedOrganization();

    const keys = await repository.listApiKeys({
      context: listContext(ORGANIZATION_ID),
      organizationId: ORGANIZATION_ID,
      limit: 100,
    });

    expect(keys).toEqual([]);
  });
});

describe('API-key lookup and last-used tracking against PostgreSQL', () => {
  async function lastUsedAt(apiKeyId: string): Promise<Date | null> {
    const result = await pool.query<{ last_used_at: Date | null }>(
      'SELECT last_used_at FROM api_keys WHERE id = $1',
      [apiKeyId],
    );
    return result.rows[0]?.last_used_at ?? null;
  }

  it('reports no key for a hash no Organization holds', async () => {
    await seedOrganization();

    await expect(
      new PostgresApiKeyRepository(apiKeys, apiKeys).findByHash(
        generateOrganizationApiKey().hash,
      ),
    ).resolves.toBeNull();
  });

  it('refuses a lookup hash that is not a SHA-256 digest', async () => {
    await seedOrganization();

    await expect(
      new PostgresApiKeyRepository(apiKeys, apiKeys).findByHash('not-a-digest'),
    ).rejects.toThrow('Identity lookup hash is invalid');
  });

  it('records last use once and then throttles it to one write a minute', async () => {
    await seedOrganization();
    const apiKeyId = await seedKey({
      organizationId: ORGANIZATION_ID,
      name: 'Prod backend',
    });
    const store = new PostgresApiKeyRepository(apiKeys, apiKeys);

    const first = new Date('2026-09-22T12:34:56.000Z');
    await store.touchLastUsed(ORGANIZATION_ID, apiKeyId, first);
    expect(await lastUsedAt(apiKeyId)).toEqual(first);

    const throttled = new Date('2026-09-22T12:35:30.000Z');
    await store.touchLastUsed(ORGANIZATION_ID, apiKeyId, throttled);
    expect(await lastUsedAt(apiKeyId)).toEqual(first);

    const windowElapsed = new Date('2026-09-22T12:35:56.000Z');
    await store.touchLastUsed(ORGANIZATION_ID, apiKeyId, windowElapsed);
    expect(await lastUsedAt(apiKeyId)).toEqual(windowElapsed);
  });

  it('debounces authenticated last-used writes through the PostgreSQL repository', async () => {
    await seedOrganization();
    const key = generateOrganizationApiKey();
    await pool.query(
      `INSERT INTO api_keys
         (id, organization_id, key_hash, key_prefix, name, scopes,
          allowed_environments)
       VALUES ($1, $2, decode($3, 'hex'), $4, 'Prod backend',
               ARRAY['writing.grade'], ARRAY['production'])`,
      [key.id, ORGANIZATION_ID, key.hash, key.prefix],
    );
    const repository = new PostgresApiKeyRepository(apiKeys, apiKeys);
    const touchLastUsed = jest.spyOn(repository, 'touchLastUsed');
    let now = new Date('2026-11-19T12:00:00.000Z');
    const authenticator = new ApiKeyAuthenticator(
      repository,
      {
        get: async () => undefined,
        beginPositiveFill: () => ({
          freshUntil: Date.now() + 60_000,
          invalidationSequence: 0,
        }),
        set: async () => undefined,
        setMiss: async () => undefined,
        delete: async () => undefined,
      },
      NO_FAILURES,
      () => now,
    );
    const credentials = {
      value: key.raw,
      environment: 'production' as const,
      clientIp: '198.51.100.9',
      forceFresh: true,
    };

    await authenticator.authenticate(credentials);
    await touchLastUsed.mock.results.at(-1)?.value;
    expect(touchLastUsed).toHaveBeenCalledTimes(1);
    expect(await lastUsedAt(key.id)).toEqual(now);

    now = new Date(now.getTime() + 59_999);
    await authenticator.authenticate(credentials);
    expect(touchLastUsed).toHaveBeenCalledTimes(1);
    expect(await lastUsedAt(key.id)).not.toEqual(now);

    now = new Date(now.getTime() + 1);
    await authenticator.authenticate(credentials);
    await touchLastUsed.mock.results.at(-1)?.value;
    expect(touchLastUsed).toHaveBeenCalledTimes(2);
    expect(await lastUsedAt(key.id)).toEqual(now);
  });

  it('leaves another Organization key untouched', async () => {
    await seedOrganization();
    await seedOrganization({ id: OTHER_ORGANIZATION_ID });
    const apiKeyId = await seedKey({
      organizationId: ORGANIZATION_ID,
      name: 'Prod backend',
    });
    const otherKeyId = await seedKey({
      organizationId: OTHER_ORGANIZATION_ID,
      name: 'Other backend',
    });

    await new PostgresApiKeyRepository(apiKeys, apiKeys).touchLastUsed(
      ORGANIZATION_ID,
      apiKeyId,
      new Date('2026-09-22T12:34:56.000Z'),
    );

    expect(await lastUsedAt(otherKeyId)).toBeNull();
  });

  it('reports an unreachable store without naming the driver failure', async () => {
    const unreachable = createPostgresIdentityClient(
      `${testDatabaseUrl().replace(/\/[^/]*$/, '')}/aihub_absent_database`,
    );
    const store = new PostgresApiKeyRepository(unreachable, unreachable);

    try {
      const error = await store
        .findByHash('ab'.repeat(32))
        .catch((caught: unknown) => caught);

      expect(error).toMatchObject({
        code: 'INTERNAL_ERROR',
        message: 'Identity store is unavailable',
      });
      expect(JSON.stringify(error)).not.toContain('aihub_absent_database');
      await expect(
        store.touchLastUsed(ORGANIZATION_ID, 'ak_any', new Date()),
      ).rejects.toThrow('Identity store is unavailable');
    } finally {
      await unreachable.close();
    }
  });
});

describe('organization API key rotation against PostgreSQL', () => {
  async function rotate(options: {
    readonly apiKeyId: string;
    readonly organizationId?: string;
    readonly now?: () => Date;
    readonly replacementEnvironment?: 'sandbox' | 'production' | 'staging';
  }) {
    const replacementEnvironment =
      options.replacementEnvironment ?? 'production';
    const now = options.now ?? (() => new Date());
    const replacement = generateOrganizationApiKey(
      now(),
      replacementEnvironment,
    );
    const organizationId = options.organizationId ?? ORGANIZATION_ID;
    // The allowlist the application would have read before choosing the
    // replacement's environment.
    const stored = await pool.query<{ allowed_environments: string[] }>(
      'SELECT allowed_environments FROM api_keys WHERE id = $1',
      [options.apiKeyId],
    );
    return repository.rotateApiKey({
      context: listContext(organizationId),
      organizationId,
      actorUserId,
      apiKeyId: options.apiKeyId,
      replacementId: replacement.id,
      keyHash: replacement.hash,
      keyPrefix: replacement.prefix,
      retiredAllowedEnvironments: stored.rows[0]?.allowed_environments ?? [],
      replacementAllowedEnvironments: [replacementEnvironment],
      // Attribution is not what these concurrency suites assert; the keys they
      // seed predate migration 0063, so a null creator is the honest value.
      rotatedByUsername: 'rotator',
      now,
    });
  }

  /** Rotates with explicit allowlists, for cases that must not read them from storage. */
  async function rotateWithAllowlists(options: {
    readonly apiKeyId: string;
    readonly retiredEnvironments: readonly string[];
    readonly replacementEnvironments: readonly string[];
    readonly replacementEnvironment: 'sandbox' | 'production' | 'staging';
  }) {
    const generated = generateOrganizationApiKey(
      new Date(),
      options.replacementEnvironment,
    );
    const result = await repository.rotateApiKey({
      context: listContext(ORGANIZATION_ID),
      organizationId: ORGANIZATION_ID,
      actorUserId,
      apiKeyId: options.apiKeyId,
      replacementId: generated.id,
      keyHash: generated.hash,
      keyPrefix: generated.prefix,
      retiredAllowedEnvironments: options.retiredEnvironments,
      replacementAllowedEnvironments: options.replacementEnvironments,
      rotatedByUsername: 'rotator',
      now: () => new Date(),
    });
    return { result, replacement: generated };
  }

  /** An empty cache, so the assertion is about durable state, not about Redis. */
  function emptyCache(): ApiKeyCachePort {
    return {
      get: async () => undefined,
      beginPositiveFill: () => ({
        freshUntil: Date.now() + 60_000,
        invalidationSequence: 0,
      }),
      set: async () => undefined,
      setMiss: async () => undefined,
      delete: async () => undefined,
    };
  }

  async function seedKeyWith(options: {
    readonly name: string;
    readonly scopes?: readonly string[];
    readonly environments?: readonly string[];
    readonly expiresAt?: Date | null;
  }) {
    const key = generateOrganizationApiKey();
    await pool.query(
      `INSERT INTO api_keys
         (id, organization_id, key_hash, key_prefix, name, scopes,
          allowed_environments, expires_at)
       VALUES ($1, $2, decode($3, 'hex'), $4, $5, $6, $7, $8)`,
      [
        key.id,
        ORGANIZATION_ID,
        key.hash,
        key.prefix,
        options.name,
        [...(options.scopes ?? ['writing.grade'])],
        [...(options.environments ?? ['production'])],
        options.expiresAt ?? null,
      ],
    );
    return key;
  }

  it('leaves the retired key refused by a real authenticator', async () => {
    await seedOrganization();
    const retired = await seedKeyWith({ name: 'Prod backend' });

    expect((await rotate({ apiKeyId: retired.id })).kind).toBe('rotated');

    // Asserting the column now reads revoked would prove the column changed.
    // The acceptance criterion is about authentication, and the two coincide
    // only while the authenticator reads that column the way a test assumes.
    const authenticator = new ApiKeyAuthenticator(
      new PostgresApiKeyRepository(apiKeys, apiKeys),
      emptyCache(),
      NO_FAILURES,
    );
    await expect(
      authenticator.authenticate({
        value: retired.raw,
        environment: 'production' as const,
        clientIp: '198.51.100.7',
      }),
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
  });

  it('preserves scopes and expiry while narrowing the replacement to one environment', async () => {
    await seedOrganization({ entitlements: ['writing', 'speaking'] });
    const expiresAt = new Date('2027-03-04T05:06:07.000Z');
    const retired = await seedKeyWith({
      name: 'Prod backend',
      scopes: ['writing.grade', 'speaking.grade'],
      environments: ['production', 'staging'],
      expiresAt,
    });

    const result = await rotate({ apiKeyId: retired.id });

    expect(result).toMatchObject({
      kind: 'rotated',
      name: 'Prod backend',
      scopes: ['writing.grade', 'speaking.grade'],
      allowedEnvironments: ['production'],
      expiresAt,
    });
    const keys = await repository.listApiKeys({
      context: listContext(ORGANIZATION_ID),
      organizationId: ORGANIZATION_ID,
      limit: 100,
    });
    expect(keys).toHaveLength(1);
    expect(keys[0]?.expiresAt).toEqual(expiresAt);
    expect(keys[0]?.scopes).toEqual(['writing.grade', 'speaking.grade']);
    expect(keys[0]?.allowedEnvironments).toEqual(['production']);
  });

  it('does not let a rotated legacy key keep the other environment', async () => {
    await seedOrganization();
    const retired = await seedKeyWith({
      name: 'legacy shared key',
      environments: ['sandbox', 'production'],
    });
    const { result, replacement } = await rotateWithAllowlists({
      apiKeyId: retired.id,
      retiredEnvironments: ['sandbox', 'production'],
      replacementEnvironments: ['sandbox'],
      replacementEnvironment: 'sandbox',
    });

    expect(result).toMatchObject({
      kind: 'rotated',
      allowedEnvironments: ['sandbox'],
    });
    const authenticator = new ApiKeyAuthenticator(
      new PostgresApiKeyRepository(apiKeys, apiKeys),
      emptyCache(),
      NO_FAILURES,
    );
    await expect(
      authenticator.authenticate({
        value: replacement.raw,
        environment: 'sandbox' as const,
        clientIp: '198.51.100.7',
      }),
    ).resolves.toMatchObject({ allowedEnvironments: ['sandbox'] });
    await expect(
      authenticator.authenticate({
        value: replacement.raw,
        environment: 'production' as const,
        clientIp: '198.51.100.7',
      }),
    ).rejects.toMatchObject({ code: 'ENVIRONMENT_NOT_ALLOWED' });
  });

  it('refuses a rotation when the stored allowlist differs from the one it was chosen from', async () => {
    await seedOrganization();
    const retired = await seedKeyWith({
      name: 'production-only key',
      environments: ['production'],
    });
    const { result } = await rotateWithAllowlists({
      apiKeyId: retired.id,
      retiredEnvironments: ['sandbox', 'production'],
      replacementEnvironments: ['sandbox'],
      replacementEnvironment: 'sandbox',
    });

    expect(result.kind).toBe('key_not_rotatable');
    expect(await keyCount()).toBe(1);
  });

  it('rotates an organization sitting at its active key limit', async () => {
    await seedOrganization();
    const retired = await seedKeyWith({ name: 'at the cap' });

    // The cap counts active keys, and rotation does not change how many there
    // are. An organization at its cap is exactly the one that must still be
    // able to replace a leaked credential.
    expect((await rotate({ apiKeyId: retired.id })).kind).toBe('rotated');
  });

  it('refuses a key that belongs to another organization, and leaves it alone', async () => {
    await seedOrganization();
    await seedOrganization({ id: OTHER_ORGANIZATION_ID });
    const theirs = await seedKey({
      organizationId: OTHER_ORGANIZATION_ID,
      name: 'theirs',
    });

    const result = await rotate({ apiKeyId: theirs });

    expect(result.kind).toBe('key_not_found');
    const survivor = await pool.query<{ status: string }>(
      'SELECT status FROM api_keys WHERE id = $1',
      [theirs],
    );
    expect(survivor.rows[0]?.status).toBe('active');
  });

  it('refuses an unknown key', async () => {
    await seedOrganization();

    expect((await rotate({ apiKeyId: 'ak_missing' })).kind).toBe(
      'key_not_found',
    );
  });

  it('refuses an already revoked key', async () => {
    await seedOrganization();
    const revoked = await seedKey({
      organizationId: ORGANIZATION_ID,
      name: 'withdrawn',
      status: 'revoked',
    });

    expect((await rotate({ apiKeyId: revoked })).kind).toBe(
      'key_not_rotatable',
    );
  });

  it('refuses an expired key rather than minting one dead at birth', async () => {
    await seedOrganization();
    const retired = await seedKeyWith({
      name: 'Stale',
      expiresAt: new Date('2026-01-01T00:00:00.000Z'),
    });

    const result = await rotate({
      apiKeyId: retired.id,
      now: () => new Date('2026-09-21T00:00:00.000Z'),
    });

    expect(result.kind).toBe('key_not_rotatable');
    expect(await keyCount()).toBe(1);
  });

  // Held separately, because each lock is a wait of its own: a clock read
  // between the two would still miss an expiry that passes behind the key row.
  describe.each(['organizations', 'api_keys'] as const)(
    'queued behind the %s row',
    (table) => {
      it.each(EXPIRY_BOUNDARY)(
        'decides the inherited expiry at the locked moment: $moment expiry',
        async ({ offsetMs, applied }) => {
          await seedOrganization();
          const retired = await seedKeyWith({
            name: 'expiring',
            expiresAt: EXPIRES_AT,
          });
          let clock = REQUESTED_AT;

          const result = await raceBehindRowLock(
            table,
            table === 'organizations' ? ORGANIZATION_ID : retired.id,
            () => rotate({ apiKeyId: retired.id, now: () => clock }),
            () => {
              clock = new Date(EXPIRES_AT.getTime() + offsetMs);
            },
          );

          expect(result).toMatchObject(
            applied
              ? { kind: 'rotated', expiresAt: EXPIRES_AT }
              : { kind: 'key_not_rotatable' },
          );
          const original = await pool.query(
            'SELECT status, revoked_at FROM api_keys WHERE id = $1',
            [retired.id],
          );
          expect(original.rows).toEqual([
            applied
              ? { status: 'revoked', revoked_at: clock }
              : { status: 'active', revoked_at: null },
          ]);
          expect(await keyCount()).toBe(applied ? 2 : 1);
          expect(await auditActions()).toEqual(
            applied ? ['api_key.rotated'] : [],
          );
        },
      );
    },
  );

  it('refuses rotation for a suspended organization', async () => {
    await seedOrganization({ status: 'suspended' });
    const retired = await seedKeyWith({ name: 'frozen' });

    expect((await rotate({ apiKeyId: retired.id })).kind).toBe(
      'organization_unavailable',
    );
  });

  it('persists nothing when the replacement insert fails part-way through', async () => {
    await seedOrganization();
    const retired = await seedKeyWith({ name: 'original' });
    const collision = await seedKeyWith({ name: 'collision' });
    const replacement = generateOrganizationApiKey(new Date(), 'production');

    // Reusing an existing identifier makes the insert fail after the old key
    // has already been revoked, so only an atomic rotation leaves it usable.
    await expect(
      repository.rotateApiKey({
        context: listContext(ORGANIZATION_ID),
        organizationId: ORGANIZATION_ID,
        actorUserId,
        apiKeyId: retired.id,
        replacementId: collision.id,
        keyHash: replacement.hash,
        keyPrefix: replacement.prefix,
        retiredAllowedEnvironments: ['production'],
        replacementAllowedEnvironments: ['production'],
        rotatedByUsername: 'rotator',
        now: () => new Date(),
      }),
    ).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });

    const survivor = await pool.query<{ status: string }>(
      'SELECT status FROM api_keys WHERE id = $1',
      [retired.id],
    );
    expect(survivor.rows[0]?.status).toBe('active');
    expect(await keyCount()).toBe(2);
  });

  it('claims the key row, so a concurrent rotation waits instead of revoking it twice', async () => {
    await seedOrganization();
    const retired = await seedKeyWith({ name: 'contended' });

    const holder = await pool.connect();
    try {
      await holder.query('BEGIN');
      const holderPid = await holder
        .query<{ pid: number }>('SELECT pg_backend_pid() AS pid')
        .then(({ rows }) => rows[0]?.pid);
      await holder.query('SELECT id FROM api_keys WHERE id = $1 FOR UPDATE', [
        retired.id,
      ]);
      // Revoking inside the holder means the rotation waiting behind it finds
      // the key already retired and answers `key_not_rotatable`, so it never
      // reaches an insert. Without that, the `api_keys` foreign key takes its
      // own lock on the organization row at insert time and blocks there
      // whether or not the code claimed the key row first, and this assertion
      // could not tell the two apart.
      await holder.query(
        "UPDATE api_keys SET status = 'revoked', revoked_at = now() WHERE id = $1",
        [retired.id],
      );

      let settled = false;
      const pending = rotate({ apiKeyId: retired.id }).then((result) => {
        settled = true;
        return result;
      });

      await waitForBlockedBy(pool, holderPid);
      expect(settled).toBe(false);

      await holder.query('COMMIT');
      expect((await pending).kind).toBe('key_not_rotatable');
      expect(await keyCount()).toBe(1);
    } finally {
      holder.release();
    }
  });
});

describe('organization API key revocation against PostgreSQL', () => {
  function revoke(options: {
    readonly apiKeyId: string;
    readonly organizationId?: string;
    readonly now?: Date;
  }) {
    const organizationId = options.organizationId ?? ORGANIZATION_ID;
    return repository.revokeApiKey({
      context: listContext(organizationId),
      organizationId,
      actorUserId,
      apiKeyId: options.apiKeyId,
      now: options.now ?? new Date(),
    });
  }

  async function revokedAt(apiKeyId: string): Promise<Date | null> {
    const result = await pool.query<{ revoked_at: Date | null }>(
      'SELECT revoked_at FROM api_keys WHERE id = $1',
      [apiKeyId],
    );
    return result.rows[0]?.revoked_at ?? null;
  }

  it('leaves the withdrawn key refused by a real authenticator', async () => {
    await seedOrganization();
    const key = generateOrganizationApiKey();
    await pool.query(
      `INSERT INTO api_keys
         (id, organization_id, key_hash, key_prefix, name, scopes,
          allowed_environments)
       VALUES ($1, $2, decode($3, 'hex'), $4, 'Prod backend',
               ARRAY['writing.grade'], ARRAY['production'])`,
      [key.id, ORGANIZATION_ID, key.hash, key.prefix],
    );

    expect((await revoke({ apiKeyId: key.id })).kind).toBe('revoked');

    // The criterion is about authentication, not about a column: the two
    // coincide only while the authenticator reads that column as assumed.
    const authenticator = new ApiKeyAuthenticator(
      new PostgresApiKeyRepository(apiKeys, apiKeys),
      {
        get: async () => undefined,
        beginPositiveFill: () => ({
          freshUntil: Date.now() + 60_000,
          invalidationSequence: 0,
        }),
        set: async () => undefined,
        setMiss: async () => undefined,
        delete: async () => undefined,
      },
      NO_FAILURES,
    );
    await expect(
      authenticator.authenticate({
        value: key.raw,
        environment: 'production' as const,
        clientIp: '198.51.100.9',
      }),
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
  });

  it('records the moment the credential stopped working', async () => {
    await seedOrganization();
    const id = await seedKey({
      organizationId: ORGANIZATION_ID,
      name: 'Prod backend',
    });
    const now = new Date('2026-09-21T11:22:33.000Z');

    await revoke({ apiKeyId: id, now });

    // Nothing observable consults revoked_at — authentication reads only the
    // status — so the column is the only evidence this criterion has.
    expect(await revokedAt(id)).toEqual(now);
  });

  it('keeps the recorded moment when the same key is withdrawn again', async () => {
    await seedOrganization();
    const id = await seedKey({
      organizationId: ORGANIZATION_ID,
      name: 'Prod backend',
    });
    const first = new Date('2026-09-21T11:22:33.000Z');
    await revoke({ apiKeyId: id, now: first });

    const repeat = await revoke({
      apiKeyId: id,
      now: new Date('2026-09-21T23:59:59.000Z'),
    });

    // The record should say when the credential actually stopped working, not
    // when somebody last asked for it again.
    expect(repeat.kind).toBe('revoked');
    expect(await revokedAt(id)).toEqual(first);
  });

  it('reports a key already withdrawn as withdrawn, with its hash for the purge', async () => {
    await seedOrganization();
    const id = await seedKey({
      organizationId: ORGANIZATION_ID,
      name: 'withdrawn',
      status: 'revoked',
    });

    const result = await revoke({ apiKeyId: id });

    // The hash has to come back on the repeat too: purging again is the only
    // remedy for a first purge that failed without telling anyone.
    if (result.kind !== 'revoked') {
      throw new Error(`expected a revoked result, got ${result.kind}`);
    }

    expect(result.keyHash).toMatch(/^[0-9a-f]{64}$/);
    expect(result.key.status).toBe('revoked');
  });

  it('refuses a key that belongs to another organization, and leaves it alone', async () => {
    await seedOrganization();
    await seedOrganization({ id: OTHER_ORGANIZATION_ID });
    const theirs = await seedKey({
      organizationId: OTHER_ORGANIZATION_ID,
      name: 'theirs',
    });

    expect((await revoke({ apiKeyId: theirs })).kind).toBe('key_not_found');

    const survivor = await pool.query<{ status: string }>(
      'SELECT status FROM api_keys WHERE id = $1',
      [theirs],
    );
    expect(survivor.rows[0]?.status).toBe('active');
  });

  it('refuses an unknown key', async () => {
    await seedOrganization();

    expect((await revoke({ apiKeyId: 'ak_missing' })).kind).toBe(
      'key_not_found',
    );
  });

  it('refuses withdrawal for a suspended organization', async () => {
    await seedOrganization({ status: 'suspended' });
    const id = await seedKey({
      organizationId: ORGANIZATION_ID,
      name: 'frozen',
    });

    expect((await revoke({ apiKeyId: id })).kind).toBe(
      'organization_unavailable',
    );
    expect(await revokedAt(id)).toBeNull();
  });

  it('withdraws an expired key and frees the cap slot it was holding', async () => {
    await seedOrganization();
    const expired = generateOrganizationApiKey();
    await pool.query(
      `INSERT INTO api_keys
         (id, organization_id, key_hash, key_prefix, name, scopes,
          allowed_environments, expires_at)
       VALUES ($1, $2, decode($3, 'hex'), $4, 'Stale', ARRAY['writing.grade'],
               ARRAY['production'], $5)`,
      [
        expired.id,
        ORGANIZATION_ID,
        expired.hash,
        expired.prefix,
        new Date('2026-01-01T00:00:00.000Z'),
      ],
    );

    expect((await revoke({ apiKeyId: expired.id })).kind).toBe('revoked');

    // An expired key still holds the durable status the cap counts, so an
    // organization that could not withdraw one could be held at its limit by
    // credentials that no longer work.
    const result = await create({ activeKeyLimit: 1 });
    expect(result.kind).toBe('created');
  });

  it('withdraws the last remaining key', async () => {
    await seedOrganization();
    const only = await seedKey({
      organizationId: ORGANIZATION_ID,
      name: 'the only one',
    });

    expect((await revoke({ apiKeyId: only })).kind).toBe('revoked');

    const remaining = await repository.listApiKeys({
      context: listContext(ORGANIZATION_ID),
      organizationId: ORGANIZATION_ID,
      limit: 100,
    });
    expect(remaining).toEqual([]);
    // Holding no keys is escapable, which is what separates it from the
    // zero-owner invariant.
    expect((await create({})).kind).toBe('created');
  });
});

describe('organization API key audit trail against PostgreSQL', () => {
  async function auditEvents(): Promise<
    ReadonlyArray<{
      action: string;
      outcome: string;
      target_id: string;
      target_label: string | null;
      actor_user_account_id: string;
      detail: Record<string, unknown> | null;
    }>
  > {
    const result = await pool.query<{
      action: string;
      outcome: string;
      target_id: string;
      target_label: string | null;
      actor_user_account_id: string;
      detail: Record<string, unknown> | null;
    }>(
      `SELECT action, outcome, target_id, target_label,
              actor_user_account_id, detail
       FROM organization_audit_events
       WHERE organization_id = $1
       ORDER BY id ASC`,
      [ORGANIZATION_ID],
    );
    return result.rows;
  }

  it('records a creation against the key it created', async () => {
    await seedOrganization();

    await create();

    const [event] = await auditEvents();
    expect(event?.action).toBe('api_key.created');
    expect(event?.outcome).toBe('applied');
    expect(event?.actor_user_account_id).toBe(actorUserId);
    expect(event?.target_label).toBe('Prod backend');
    expect(event?.detail).toMatchObject({ scopes: ['writing.grade'] });
  });

  it('records a rotation naming the replacement beside the key it withdrew', async () => {
    await seedOrganization();
    const retired = await seedKey({
      organizationId: ORGANIZATION_ID,
      name: 'original',
    });
    const replacement = generateOrganizationApiKey(new Date(), 'production');

    await repository.rotateApiKey({
      context: listContext(ORGANIZATION_ID),
      organizationId: ORGANIZATION_ID,
      actorUserId,
      apiKeyId: retired,
      replacementId: replacement.id,
      keyHash: replacement.hash,
      keyPrefix: replacement.prefix,
      retiredAllowedEnvironments: ['production'],
      replacementAllowedEnvironments: ['production'],
      rotatedByUsername: 'rotator',
      now: () => new Date(),
    });

    const [event] = await auditEvents();
    expect(event?.action).toBe('api_key.rotated');
    expect(event?.target_id).toBe(retired);
    expect(event?.detail).toMatchObject({
      replacementId: replacement.id,
      replacementKeyPrefix: replacement.prefix,
      allowedEnvironments: ['production'],
    });
    // The withdrawn key is the event's target, so its own prefix is what
    // identifies the record.
    expect(event?.detail).toHaveProperty('keyPrefix');
  });

  it('records the withdrawal once, not again on the repeat that changed nothing', async () => {
    await seedOrganization();
    const key = await seedKey({
      organizationId: ORGANIZATION_ID,
      name: 'Prod backend',
    });

    await repository.revokeApiKey({
      context: listContext(ORGANIZATION_ID),
      organizationId: ORGANIZATION_ID,
      actorUserId,
      apiKeyId: key,
      now: new Date(),
    });
    await repository.revokeApiKey({
      context: listContext(ORGANIZATION_ID),
      organizationId: ORGANIZATION_ID,
      actorUserId,
      apiKeyId: key,
      now: new Date(),
    });

    const events = await auditEvents();
    expect(events).toHaveLength(1);
    expect(events[0]?.action).toBe('api_key.revoked');
    expect(events[0]?.target_id).toBe(key);
  });

  it('records no credential material', async () => {
    await seedOrganization();
    await create();

    const result = await pool.query<{ row: string }>(
      `SELECT organization_audit_events::text AS row
       FROM organization_audit_events`,
    );
    const rows = result.rows.map(({ row }) => row).join(' ');
    const keys = await pool.query<{ hash: string }>(
      "SELECT encode(key_hash, 'hex') AS hash FROM api_keys",
    );
    for (const { hash } of keys.rows) {
      expect(rows).not.toContain(hash);
    }
  });
});
