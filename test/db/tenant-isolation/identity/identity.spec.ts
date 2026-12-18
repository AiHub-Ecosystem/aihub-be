import { Response } from 'undici';

import { ApiKeyAuthenticator } from '@/modules/identity/api-keys/application/authentication/api-key-authenticator';
import {
  generateOrganizationApiKey,
  hashApiKey,
} from '@/modules/identity/api-keys/application/organization-api-key-generator';
import { PostgresApiKeyRepository } from '@/modules/identity/api-keys/infrastructure/postgres-api-key.repository';
import { PostgresOrganizationIdentityConfigRepository } from '@/modules/identity/organization-identity-configuration/infrastructure/postgres-organization-identity-config.repository';
import { createPostgresIdentityClient } from '@/modules/identity/shared/infrastructure/postgres/postgres-identity.client';
import { RedisAuthFailureCounter } from '@/modules/identity/shared/infrastructure/redis/redis-auth-failure-counter';
import { RedisIdentityStore } from '@/modules/identity/shared/infrastructure/redis/redis-identity.store';
import { UserAssertionVerifier } from '@/modules/identity/user-assertions/application/user-assertion-verifier';
import { UserIdentityResolver } from '@/modules/identity/user-assertions/application/user-identity-resolver';
import { JoseUserAssertionCrypto } from '@/modules/identity/user-assertions/infrastructure/jose-user-assertion-crypto';
import { JwksKeyProvider } from '@/modules/identity/user-assertions/infrastructure/jwks/jwks-key-provider';

import {
  createTestPool,
  testDatabaseUrlForRequestRole,
} from '../../shared/database';

import {
  ORGANIZATION_A,
  ORGANIZATION_B,
  TEST_NOW,
  type TenantIsolationFixture,
  type TenantIsolationRedisClients,
  createTenantIdentity,
  createTenantIsolationRedisClients,
  resetTenantIsolation,
  seedTenantIsolation,
  signUserAssertion,
} from '../fixtures';

let pool: ReturnType<typeof createTestPool>;
let redisClients: TenantIsolationRedisClients;
let fixture: TenantIsolationFixture;
let identityClient: ReturnType<typeof createPostgresIdentityClient>;
let configRepository: PostgresOrganizationIdentityConfigRepository;
let identityStore: RedisIdentityStore;
let failureCounter: RedisAuthFailureCounter;
let authenticator: ApiKeyAuthenticator;
const IDENTITY_CACHE_HMAC_KEY = Buffer.alloc(32, 11);

function nowSeconds(): number {
  return Math.floor(TEST_NOW.getTime() / 1_000);
}

beforeAll(() => {
  pool = createTestPool();
  redisClients = createTenantIsolationRedisClients();
  identityClient = createPostgresIdentityClient(
    testDatabaseUrlForRequestRole(),
  );
  configRepository = new PostgresOrganizationIdentityConfigRepository(
    identityClient,
  );
  identityStore = new RedisIdentityStore(
    '',
    redisClients.identity,
    IDENTITY_CACHE_HMAC_KEY,
  );
  failureCounter = new RedisAuthFailureCounter('', redisClients.identity);
  authenticator = new ApiKeyAuthenticator(
    new PostgresApiKeyRepository(identityClient, identityClient),
    identityStore,
    failureCounter,
    () => TEST_NOW,
  );
});

beforeEach(async () => {
  await resetTenantIsolation(pool, redisClients.raw);
  fixture = await seedTenantIsolation(
    pool,
    await createTenantIdentity(
      'https://tenant-a.example.test',
      'tenant-shared-key',
    ),
    await createTenantIdentity(
      'https://tenant-b.example.test',
      'tenant-shared-key',
    ),
    generateOrganizationApiKey(TEST_NOW),
    generateOrganizationApiKey(TEST_NOW),
  );
});

afterAll(async () => {
  await identityClient?.close();
  await pool?.end();
  await redisClients?.raw.quit();
});

describe('tenant isolation for identity boundaries', () => {
  // Presence-shaped: A's key resolves to A, and B's cache key is absent.
  it('keeps API-key ownership, entitlements, and cache state with its Organization', async () => {
    const first = await authenticator.authenticate({
      value: fixture.organizationA.apiKey.raw,
      environment: 'production',
      clientIp: '127.0.0.1',
    });
    const warm = await authenticator.authenticate({
      value: fixture.organizationA.apiKey.raw,
      environment: 'production',
      clientIp: '127.0.0.1',
    });

    expect(first).toMatchObject({
      organizationId: ORGANIZATION_A,
      apiKeyId: fixture.organizationA.apiKey.id,
      scopes: ['writing.grade'],
      monthlyRequestQuota: 1,
    });
    expect(warm).toEqual(first);
    await expect(
      redisClients.raw.get(
        `aihub:v1:key:${hashApiKey(fixture.organizationA.apiKey.raw)}`,
      ),
    ).resolves.toEqual(expect.stringContaining(ORGANIZATION_A));
    await expect(
      redisClients.raw.get(
        `aihub:v1:key:${hashApiKey(fixture.organizationB.apiKey.raw)}`,
      ),
    ).resolves.toBeNull();
  });

  // Refusal-shaped: B's assertion is rejected for A's Organization.
  it('does not resolve another Organization configuration after authenticating this API key', async () => {
    const authenticated = await authenticator.authenticate({
      value: fixture.organizationA.apiKey.raw,
      environment: 'production',
      clientIp: '127.0.0.1',
    });
    const assertion = await signUserAssertion(
      fixture.organizationB.identity,
      new Date(),
    );
    const verifier = new UserIdentityResolver(
      configRepository,
      new UserAssertionVerifier(
        new JwksKeyProvider(identityStore, undefined, undefined, () =>
          TEST_NOW.getTime(),
        ),
        new JoseUserAssertionCrypto(),
        identityStore,
        nowSeconds,
      ),
    );

    expect(authenticated.organizationId).toBe(ORGANIZATION_A);
    await expect(
      verifier.resolve({
        value: assertion,
        organizationId: authenticated.organizationId,
      }),
    ).rejects.toMatchObject({ code: 'INVALID_USER_IDENTITY' });
  });

  // Refusal-shaped: A's declared mode applies to A, B's rejects the same subject.
  it('treats a disabled identity configuration as declared mode for that Organization only', async () => {
    await pool.query(
      `UPDATE organization_identity_configs
       SET status = 'disabled'
       WHERE organization_id = $1`,
      [ORGANIZATION_A],
    );
    const resolver = new UserIdentityResolver(
      configRepository,
      new UserAssertionVerifier(
        new JwksKeyProvider(identityStore, undefined, undefined, () =>
          TEST_NOW.getTime(),
        ),
        new JoseUserAssertionCrypto(),
        identityStore,
        nowSeconds,
      ),
    );

    await expect(
      resolver.resolve({
        value: 'student_456',
        organizationId: ORGANIZATION_A,
      }),
    ).resolves.toEqual({
      userId: 'student_456',
      organizationId: ORGANIZATION_A,
      scopes: [],
      mode: 'declared_id',
    });
    await expect(
      resolver.resolve({
        value: 'student_456',
        organizationId: ORGANIZATION_B,
      }),
    ).rejects.toMatchObject({ code: 'INVALID_USER_IDENTITY' });
  });

  // Presence-shaped: both JWKS caches populate, and neither contains the other's keys.
  it('rejects a forged cached JWKS before verifying an assertion', async () => {
    await pool.query(
      `UPDATE organization_identity_configs
       SET jwks_url = $2, public_keys_jwks = NULL
       WHERE organization_id = $1`,
      [ORGANIZATION_A, 'https://tenant-a.example.test/jwks'],
    );
    await pool.query(
      `UPDATE organization_identity_configs
       SET jwks_url = $2, public_keys_jwks = NULL
       WHERE organization_id = $1`,
      [ORGANIZATION_B, 'https://tenant-b.example.test/jwks'],
    );

    const configVersionResult = await pool.query<{ configVersion: string }>(
      `SELECT jwks_cache_version::text AS "configVersion"
       FROM organization_identity_configs
       WHERE organization_id = $1`,
      [ORGANIZATION_A],
    );
    const configVersion = configVersionResult.rows[0]?.configVersion;
    if (configVersion === undefined) {
      throw new Error('tenant A identity configuration is missing');
    }
    const forgedCacheKey = `aihub:v1:jwks:${ORGANIZATION_A}:${configVersion}:0`;
    await redisClients.raw.set(
      forgedCacheKey,
      JSON.stringify({
        jwks: fixture.organizationB.identity.jwks,
        freshUntil: Date.now() + 60_000,
        staleUntil: Date.now() + 120_000,
      }),
      'EX',
      120,
    );

    const fetched: string[] = [];
    const fetcher = async (url: string) => {
      fetched.push(url);
      const organization = url.includes('tenant-a')
        ? fixture.organizationA
        : fixture.organizationB;
      return new Response(JSON.stringify(organization.identity.jwks), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    };
    const resolver = () => ({
      resolve4: async () => ['8.8.8.8'],
      resolve6: async () => [],
      cancel: () => undefined,
    });
    const provider = new JwksKeyProvider(
      new RedisIdentityStore(
        '',
        redisClients.identity,
        IDENTITY_CACHE_HMAC_KEY,
      ),
      fetcher,
      resolver,
      Date.now,
    );
    const verifier = new UserIdentityResolver(
      configRepository,
      new UserAssertionVerifier(
        provider,
        new JoseUserAssertionCrypto(),
        identityStore,
        nowSeconds,
      ),
    );
    const sharedJti = 'same-jti-in-two-organizations';
    const assertionA = await signUserAssertion(
      fixture.organizationA.identity,
      new Date(),
      'aihub',
      sharedJti,
    );
    const assertionB = await signUserAssertion(
      fixture.organizationB.identity,
      new Date(),
      'aihub',
      sharedJti,
    );
    const forgedAssertion = await signUserAssertion({
      ...fixture.organizationB.identity,
      issuer: fixture.organizationA.identity.issuer,
    });

    await expect(
      verifier.resolve({
        value: forgedAssertion,
        organizationId: ORGANIZATION_A,
      }),
    ).rejects.toMatchObject({ code: 'INVALID_USER_IDENTITY' });

    await expect(
      verifier.resolve({
        value: assertionA,
        organizationId: ORGANIZATION_A,
      }),
    ).resolves.toEqual({
      userId: 'shared-subject',
      organizationId: ORGANIZATION_A,
      scopes: [],
      mode: 'signed_assertion',
    });
    await expect(
      verifier.resolve({
        value: assertionB,
        organizationId: ORGANIZATION_A,
      }),
    ).rejects.toMatchObject({ code: 'INVALID_USER_IDENTITY' });
    await expect(
      verifier.resolve({
        value: await signUserAssertion(
          fixture.organizationB.identity,
          new Date(),
          'aihub',
          sharedJti,
        ),
        organizationId: ORGANIZATION_B,
      }),
    ).resolves.toEqual({
      userId: 'shared-subject',
      organizationId: ORGANIZATION_B,
      scopes: [],
      mode: 'signed_assertion',
    });
    await verifier.resolve({
      value: await signUserAssertion(
        fixture.organizationB.identity,
        new Date(),
      ),
      organizationId: ORGANIZATION_B,
    });

    expect(fetched).toEqual([
      'https://tenant-a.example.test/jwks',
      // The forged cached key set carries tenant B's material under tenant A's
      // `kid`, so verification fails and #1977 reloads once for a real rotation.
      'https://tenant-a.example.test/jwks',
      'https://tenant-b.example.test/jwks',
    ]);
    const organizationAKeys = await redisClients.raw.keys(
      `aihub:v1:jwks:${ORGANIZATION_A}:*`,
    );
    const organizationBKeys = await redisClients.raw.keys(
      `aihub:v1:jwks:${ORGANIZATION_B}:*`,
    );
    expect(organizationAKeys.length).toBeGreaterThan(0);
    expect(organizationBKeys.length).toBeGreaterThan(0);
    expect(organizationAKeys).not.toEqual(organizationBKeys);
  });
});
