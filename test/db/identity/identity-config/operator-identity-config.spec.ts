import { SignJWT, exportJWK, generateKeyPair } from 'jose';
import type { Pool } from 'pg';
import { ulid } from 'ulid';

import { runSetIdentityConfigCommand } from '@/cli/commands/identity-config';
import { createRequestContext } from '@/common/request-context/request-context.factory';
import { PostgresOrganizationIdentityConfigRepository } from '@/modules/identity/organization-identity-configuration/infrastructure/postgres-organization-identity-config.repository';
import type { PublicJsonWebKeySet } from '@/modules/identity/shared/domain/organization-identity-config';
import { createPostgresIdentityClient } from '@/modules/identity/shared/infrastructure/postgres/postgres-identity.client';
import type {
  JwksCacheEntry,
  JwksCachePort,
} from '@/modules/identity/user-assertions/application/jwks-cache.port';
import { UserAssertionVerifier } from '@/modules/identity/user-assertions/application/user-assertion-verifier';
import { UserIdentityResolver } from '@/modules/identity/user-assertions/application/user-identity-resolver';
import { JoseUserAssertionCrypto } from '@/modules/identity/user-assertions/infrastructure/jose-user-assertion-crypto';
import { JwksKeyProvider } from '@/modules/identity/user-assertions/infrastructure/jwks/jwks-key-provider';

import {
  createTestPool,
  resetIdentityTables,
  testDatabaseUrlForRequestRole,
} from '../../shared/database';

let pool: Pool;
let client: ReturnType<typeof createPostgresIdentityClient>;
let repository: PostgresOrganizationIdentityConfigRepository;
let organizationId: string;
let operatorId: string;
let oldKeys: Awaited<ReturnType<typeof generateKeyPair>>;
let oldJwks: PublicJsonWebKeySet;
let newJwks: PublicJsonWebKeySet;

beforeAll(async () => {
  pool = createTestPool();
  client = createPostgresIdentityClient(testDatabaseUrlForRequestRole());
  repository = new PostgresOrganizationIdentityConfigRepository(client);
  oldKeys = await generateKeyPair('ES256');
  const replacement = await generateKeyPair('ES256');
  oldJwks = {
    keys: [{ ...(await exportJWK(oldKeys.publicKey)), kid: 'signing-key' }],
  };
  newJwks = {
    keys: [{ ...(await exportJWK(replacement.publicKey)), kid: 'signing-key' }],
  };
});

afterAll(async () => {
  await client.close();
  await pool.end();
});

beforeEach(async () => {
  await resetIdentityTables(pool);
  organizationId = `org_${ulid()}`;
  operatorId = `usr_${ulid()}`;
  await pool.query(
    `INSERT INTO organizations (id, name, entitlements, rate_limit_rpm, max_concurrent, monthly_request_quota, hard_stop_on_quota)
     VALUES ($1, 'Acme', ARRAY['writing'], 60, 5, 100, true)`,
    [organizationId],
  );
  await pool.query(
    `INSERT INTO user_accounts (id, username, status, created_at, updated_at)
     VALUES ($1, 'ops-alice', 'active', now(), now())`,
    [operatorId],
  );
});

function fixture() {
  const entries = new Map<string, JwksCacheEntry>();
  let generation = 0;
  let invalidations = 0;
  let jwks = oldJwks;
  const cache: JwksCachePort = {
    getJwks: async (_id, version) => {
      const entry = entries.get(`${version}:${generation}`);
      return {
        generation: String(generation),
        ...(entry === undefined ? {} : { entry }),
      };
    },
    setJwks: async (_id, version, stamp, entry) => {
      entries.set(`${version}:${stamp}`, entry);
      return true;
    },
    deleteJwks: async () => {
      generation += 1;
      invalidations += 1;
    },
    tryAcquireRefresh: async () => ({
      acquired: true,
      available: true,
      ownerToken: 'owner-1',
    }),
  };
  const keys = new JwksKeyProvider(
    cache,
    async () => new Response(JSON.stringify(jwks)),
    () => ({
      resolve4: async () => ['8.8.8.8'],
      resolve6: async () => [],
      cancel: jest.fn(),
    }),
  );
  const resolver = new UserIdentityResolver(
    repository,
    new UserAssertionVerifier(keys, new JoseUserAssertionCrypto(), {
      currentTimeSeconds: async () => Math.floor(Date.now() / 1_000),
      reserve: async () => true,
    }),
  );
  const run = (
    overrides: Partial<Parameters<typeof runSetIdentityConfigCommand>[0]> = {},
  ) =>
    runSetIdentityConfigCommand({
      databaseUrl: testDatabaseUrlForRequestRole(),
      redisUrl: undefined,
      organizationId,
      actorUsername: 'ops-alice',
      disableOnly: false,
      issuer: 'https://acme.edu',
      jwksUrl: 'https://acme.edu/keys',
      allowedAlgorithms: ['ES256'],
      cache,
      keys,
      emit: () => undefined,
      ...overrides,
    });
  return {
    run,
    resolver,
    rotate: () => {
      jwks = newJwks;
    },
    invalidations: () => invalidations,
  };
}

async function assertion(): Promise<string> {
  return new SignJWT({ sub: 'end-user-1', jti: ulid() })
    .setProtectedHeader({ alg: 'ES256', kid: 'signing-key' })
    .setIssuer('https://acme.edu')
    .setAudience('aihub')
    .setIssuedAt()
    .setExpirationTime('1m')
    .sign(oldKeys.privateKey);
}

async function events(): Promise<Record<string, unknown>[]> {
  return (
    await pool.query<Record<string, unknown>>(
      `SELECT actor_user_account_id, actor_source, action, detail FROM organization_audit_events
     WHERE organization_id = $1 ORDER BY occurred_at, id`,
      [organizationId],
    )
  ).rows;
}

describe('operator identity configuration shared write path', () => {
  it('does not reclaim a released issuer when disabling again', async () => {
    const { run } = fixture();
    await run();
    await pool.query(
      `UPDATE organization_identity_configs SET issuer_claimed = false, status = 'disabled' WHERE organization_id = $1`,
      [organizationId],
    );

    expect(await run({ disableOnly: true })).toBe('already_disabled');

    expect(
      (
        await pool.query(
          'SELECT issuer_claimed FROM organization_identity_configs WHERE organization_id = $1',
          [organizationId],
        )
      ).rows,
    ).toEqual([{ issuer_claimed: false }]);
    expect(await events()).toHaveLength(1);
  });

  it.each([false, true])(
    'refuses the previous signing key on the very next request (disable=%s)',
    async (disableOnly) => {
      const { run, resolver, rotate } = fixture();
      expect(await run()).toBe('saved');
      const signedAssertion = await assertion();
      await expect(
        resolver.resolve({ organizationId, value: signedAssertion }),
      ).resolves.toMatchObject({ userId: 'end-user-1' });
      const first = await repository.findByOrganizationId(organizationId);
      rotate();

      expect(
        await run(
          disableOnly
            ? { disableOnly: true }
            : { jwksUrl: 'https://acme.edu/rotated-keys' },
        ),
      ).toBe(disableOnly ? 'disabled' : 'saved');

      await expect(
        resolver.resolve({ organizationId, value: signedAssertion }),
      ).rejects.toMatchObject({ code: 'INVALID_USER_IDENTITY' });
      const changed = await repository.findByOrganizationId(organizationId);
      expect(changed?.jwksCacheVersion).not.toBe(first?.jwksCacheVersion);
      expect(changed?.revision).toBe('2');
      const audit = await events();
      expect(audit).toHaveLength(2);
      expect(audit).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            actor_user_account_id: operatorId,
            actor_source: 'self_declared_operator',
            action: 'organization.identity_config_set',
          }),
        ]),
      );
    },
  );

  it.each([false, true])(
    'refuses stale operator revisions with no write, audit or purge (disable=%s)',
    async (disableOnly) => {
      const { run, invalidations } = fixture();
      await run();
      await run({ maxAssertionTtlSeconds: 600 });
      const before = await repository.findByOrganizationId(organizationId);
      const audit = await events();
      const purges = invalidations();

      expect(await run({ disableOnly, expectRevision: '1' })).toBe(
        'precondition_failed',
      );

      expect(await repository.findByOrganizationId(organizationId)).toEqual(
        before,
      );
      expect(await events()).toEqual(audit);
      expect(invalidations()).toBe(purges);
    },
  );

  it('shares revision checks and preserves an operator disable on the owner write path', async () => {
    const { run } = fixture();
    await run();
    expect(await run({ disableOnly: true, expectRevision: '1' })).toBe(
      'disabled',
    );
    await pool.query(
      `INSERT INTO organization_members (organization_id, user_account_id, role, status) VALUES ($1, $2, 'owner', 'active')`,
      [organizationId, operatorId],
    );
    const save = (revision: string) =>
      repository.saveForOwner({
        context: createRequestContext({
          requestId: `req_${ulid()}`,
          receivedAt: new Date(),
          deadlineMs: 5_000,
          userId: operatorId,
          scopes: [],
        }),
        organizationId,
        userId: operatorId,
        issuer: 'https://acme.edu',
        jwksUrl: 'https://acme.edu/keys',
        publicKeysJwks: null,
        allowedAlgorithms: ['ES256'],
        maxAssertionTtlSeconds: 900,
        sourceKind: 'url',
        keyThumbprints: [],
        precondition: { kind: 'revision', revision },
      });

    expect(await save('1')).toEqual({ kind: 'precondition_failed' });
    expect(await save('2')).toMatchObject({
      kind: 'saved',
      config: { status: 'disabled', revision: '3' },
    });
  });

  it('retries a failed purge without a duplicate audit event', async () => {
    const { run } = fixture();
    const failedCache: JwksCachePort = {
      getJwks: async () => ({ generation: '0' }),
      setJwks: async () => true,
      tryAcquireRefresh: async () => ({
        acquired: true,
        available: true,
        ownerToken: 'owner-1',
      }),
      deleteJwks: async () => {
        throw new Error('cache offline');
      },
    };
    await expect(run({ cache: failedCache })).rejects.toMatchObject({
      code: 'IDENTITY_CONFIG_CACHE_UNAVAILABLE',
    });
    expect(
      await repository.findByOrganizationId(organizationId),
    ).not.toBeNull();

    expect(await run()).toBe('unchanged');
    expect(await events()).toHaveLength(1);
  });

  it('allows exactly one concurrent operator change from a shared revision', async () => {
    const { run } = fixture();
    await run();

    const outcomes = await Promise.all([
      run({ expectRevision: '1', maxAssertionTtlSeconds: 600 }),
      run({ expectRevision: '1', maxAssertionTtlSeconds: 900 }),
    ]);

    expect(outcomes.sort()).toEqual(['precondition_failed', 'saved']);
    expect(
      (await repository.findByOrganizationId(organizationId))?.revision,
    ).toBe('2');
    expect(await events()).toHaveLength(2);
  });

  it('rolls back the configuration if its audit event cannot be persisted', async () => {
    const { run } = fixture();
    await pool.query(
      `ALTER TABLE organization_audit_events ADD CONSTRAINT test_identity_actor CHECK (actor_source <> 'self_declared_operator') NOT VALID`,
    );
    try {
      await expect(run()).rejects.toBeDefined();
      expect(await repository.findByOrganizationId(organizationId)).toBeNull();
      expect(await events()).toEqual([]);
    } finally {
      await pool.query(
        'ALTER TABLE organization_audit_events DROP CONSTRAINT test_identity_actor',
      );
    }
  });
});
