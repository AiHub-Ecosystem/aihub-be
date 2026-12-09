import type Redis from 'ioredis';
import type { Pool } from 'pg';
import { ulid } from 'ulid';

import { purgeApiKeyCache } from '@/cli/clients/runtime/cli-redis';
import { createRequestContext } from '@/common/request-context/request-context.factory';
import { ApiKeyAuthenticator } from '@/modules/identity/api-keys/application/authentication/api-key-authenticator';
import {
  type ApiKeyCacheFillTicket,
  type ApiKeyRecord,
  type ApiKeyRepositoryPort,
  type AuthFailureCounterPort,
  apiKeyCacheKey,
  apiKeyCacheTombstoneKey,
} from '@/modules/identity/api-keys/application/authentication/api-key-authenticator.port';
import { RevokeOrganizationApiKey } from '@/modules/identity/api-keys/application/manage/revoke-organization-api-key';
import { RotateOrganizationApiKey } from '@/modules/identity/api-keys/application/manage/rotate-organization-api-key';
import {
  generateOrganizationApiKey,
  hashApiKey,
} from '@/modules/identity/api-keys/application/organization-api-key-generator';
import { PostgresApiKeyRepository } from '@/modules/identity/api-keys/infrastructure/postgres-api-key.repository';
import { PostgresOrganizationApiKeyRepository } from '@/modules/identity/api-keys/infrastructure/postgres-organization-api-key.repository';
import { PostgresOrganizationMembershipRepository } from '@/modules/identity/membership/infrastructure/postgres-organization-membership.repository';
import {
  type IdentityFixtureClient,
  createPostgresIdentityClient,
} from '@/modules/identity/shared/infrastructure/postgres/postgres-identity.client';
import {
  IoredisIdentityClient,
  type RedisIdentityClient,
} from '@/modules/identity/shared/infrastructure/redis/redis-identity-client';
import { RedisIdentityStore } from '@/modules/identity/shared/infrastructure/redis/redis-identity.store';

import {
  createTestPool,
  resetIdentityTables,
  sandboxTestRedisUrl,
  testDatabaseUrl,
} from '../../shared/database';
import { openFlushedSandboxRedis } from '../../shared/fixtures/flushed-sandbox-redis';

const ORGANIZATION_ID = 'org_fence_db';
const HMAC_KEY = Buffer.alloc(32, 0x4b);

let pool: Pool;
let identityClient: IdentityFixtureClient;
let redisA: Redis;
let redisB: Redis;
let actorUserId: string;

interface ClientControls {
  failReads?: boolean;
  failInvalidation?: boolean;
  beforeFencedSet?: () => Promise<void>;
}

function controlledRedisClient(
  client: Redis,
  controls: ClientControls = {},
): RedisIdentityClient {
  const base = new IoredisIdentityClient(client);
  return {
    get: (key) =>
      controls.failReads
        ? Promise.reject(new Error('Redis read unavailable'))
        : base.get(key),
    mget: (...keys) =>
      controls.failReads
        ? Promise.reject(new Error('Redis read unavailable'))
        : base.mget(...keys),
    pttl: base.pttl.bind(base),
    set: base.set.bind(base),
    del: base.del.bind(base),
    incr: base.incr.bind(base),
    eval: async (script, numberOfKeys, ...args) => {
      if (controls.failInvalidation && script.includes("'DEL'")) {
        throw new Error('Redis invalidation unavailable');
      }
      if (
        controls.beforeFencedSet !== undefined &&
        script.includes("'EXISTS'")
      ) {
        await controls.beforeFencedSet();
      }
      return base.eval(script, numberOfKeys, ...args);
    },
    expire: base.expire.bind(base),
    quit: base.quit.bind(base),
  };
}

function controlledClock(start: number) {
  let elapsed = 0;
  jest.spyOn(Date, 'now').mockImplementation(() => start + elapsed);
  jest.spyOn(performance, 'now').mockImplementation(() => elapsed);
  return {
    now: () => start + elapsed,
    advance: (ms: number) => {
      elapsed += ms;
    },
  };
}

const NO_LIMIT_FAILURE_COUNTER: AuthFailureCounterPort = {
  get: async () => 0,
  recordFailure: async () => 1,
  consumeSandboxKeyLookup: async () => true,
  consumeUncachedLookup: async () => ({ allowed: true }),
};

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

class BarrierRepository implements ApiKeyRepositoryPort {
  calls = 0;
  private holdNext = false;
  private started = deferred<void>();
  private release = deferred<void>();

  constructor(private readonly inner: ApiKeyRepositoryPort) {}

  holdNextLookup(): {
    readonly started: Promise<void>;
    readonly release: () => void;
  } {
    this.holdNext = true;
    this.started = deferred<void>();
    this.release = deferred<void>();
    return {
      started: this.started.promise,
      release: () => this.release.resolve(),
    };
  }

  async findByHash(hashHex: string): Promise<ApiKeyRecord | null> {
    this.calls += 1;
    const record = await this.inner.findByHash(hashHex);
    if (!this.holdNext) {
      return record;
    }
    this.holdNext = false;
    this.started.resolve();
    await this.release.promise;
    return record;
  }

  touchLastUsed(
    organizationId: string,
    apiKeyId: string,
    usedAt: Date,
  ): Promise<void> {
    return this.inner.touchLastUsed(organizationId, apiKeyId, usedAt);
  }
}

async function seedOrganizationWithOwner(): Promise<string> {
  const userId = `usr_${ulid()}`;
  await pool.query(
    `INSERT INTO user_accounts (id, username, status, created_at, updated_at)
     VALUES ($1, $2, 'active', now(), now())`,
    [userId, `owner-${userId.slice(4, 14).toLowerCase()}`],
  );
  await pool.query(
    `INSERT INTO organizations (id, name, status, entitlements)
     VALUES ($1, $2, 'active', $3)`,
    [ORGANIZATION_ID, 'Fence Test Org', ['writing']],
  );
  await pool.query(
    `INSERT INTO organization_members
       (organization_id, user_account_id, role, status, created_at, updated_at)
     VALUES ($1, $2, 'owner', 'active', now(), now())`,
    [ORGANIZATION_ID, userId],
  );
  return userId;
}

async function seedApiKey(
  allowedEnvironments: readonly string[] = ['production'],
) {
  const generated = generateOrganizationApiKey();
  await pool.query(
    `INSERT INTO api_keys
       (id, organization_id, key_hash, key_prefix, name, scopes,
        allowed_environments, status, created_at)
     VALUES ($1, $2, decode($3, 'hex'), $4, $5, $6, $7, 'active', now())`,
    [
      generated.id,
      ORGANIZATION_ID,
      generated.hash,
      generated.prefix,
      'Fence Test Key',
      ['writing.grade'],
      [...allowedEnvironments],
    ],
  );
  return generated;
}

function mutationContext() {
  return createRequestContext({
    requestId: `req_${ulid()}`,
    receivedAt: new Date(),
    deadlineMs: 5_000,
    organizationId: ORGANIZATION_ID,
    userId: actorUserId,
    scopes: [],
  });
}

function buildActors(
  controlsA: ClientControls = {},
  controlsB: ClientControls = {},
) {
  const storeA = new RedisIdentityStore(
    '',
    controlledRedisClient(redisA, controlsA),
    HMAC_KEY,
  );
  const storeB = new RedisIdentityStore(
    '',
    controlledRedisClient(redisB, controlsB),
    HMAC_KEY,
  );
  const pgRepo = new PostgresApiKeyRepository(identityClient, identityClient);
  const barrierRepoA = new BarrierRepository(pgRepo);
  const barrierRepoB = new BarrierRepository(pgRepo);
  const authenticatorA = new ApiKeyAuthenticator(
    barrierRepoA,
    storeA,
    NO_LIMIT_FAILURE_COUNTER,
  );
  const authenticatorB = new ApiKeyAuthenticator(
    barrierRepoB,
    storeB,
    NO_LIMIT_FAILURE_COUNTER,
  );
  const membership = new PostgresOrganizationMembershipRepository(
    identityClient,
  );
  const orgApiKeys = new PostgresOrganizationApiKeyRepository(identityClient);
  const revokeUseCase = new RevokeOrganizationApiKey(
    membership,
    orgApiKeys,
    storeA,
  );
  const rotateUseCase = new RotateOrganizationApiKey(
    membership,
    orgApiKeys,
    storeA,
  );

  return {
    storeA,
    storeB,
    barrierRepoA,
    barrierRepoB,
    authenticatorA,
    authenticatorB,
    revokeUseCase,
    rotateUseCase,
  };
}

beforeAll(async () => {
  pool = createTestPool();
  identityClient = createPostgresIdentityClient(testDatabaseUrl());
  redisA = await openFlushedSandboxRedis();
  redisB = redisA.duplicate({ enableOfflineQueue: true });
  await redisB.ping();
});

beforeEach(async () => {
  await resetIdentityTables(pool);
  await redisA.flushdb();
  actorUserId = await seedOrganizationWithOwner();
});

afterEach(() => {
  jest.restoreAllMocks();
});

afterAll(async () => {
  await redisB.quit();
  await redisA.quit();
  await identityClient.close();
  await pool.end();
});

describe('API-key cache invalidation fence (Postgres + Redis)', () => {
  it('fences a pre-revocation lookup released before its deadline on both processes', async () => {
    const clock = controlledClock(Date.now());
    const key = await seedApiKey();
    const {
      storeA,
      authenticatorA,
      authenticatorB,
      barrierRepoA,
      revokeUseCase,
    } = buildActors();
    const fillTicketSpy = jest.spyOn(storeA, 'beginPositiveFill');
    const barrier = barrierRepoA.holdNextLookup();

    const preRevocationAuth = authenticatorA.authenticate({
      value: key.raw,
      environment: 'production',
      clientIp: '198.51.100.10',
    });
    await barrier.started;
    const deadline = (
      fillTicketSpy.mock.results[0]?.value as ApiKeyCacheFillTicket | undefined
    )?.freshUntil as number;

    await revokeUseCase.revoke({
      context: mutationContext(),
      userId: actorUserId,
      organizationId: ORGANIZATION_ID,
      apiKeyId: key.id,
    });

    // Release well BEFORE the original cache deadline.
    clock.advance(5_000);
    expect(clock.now()).toBeLessThan(deadline);
    barrier.release();
    await expect(preRevocationAuth).resolves.toMatchObject({
      apiKeyId: key.id,
    });
    expect(await redisA.get(apiKeyCacheKey(key.hash))).toBeNull();
    expect(await redisA.get(apiKeyCacheTombstoneKey(key.hash))).toBe('1');

    // Both the originating process and the second process refuse immediately.
    await expect(
      authenticatorA.authenticate({
        value: key.raw,
        environment: 'production',
        clientIp: '198.51.100.10',
      }),
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
    await expect(
      authenticatorB.authenticate({
        value: key.raw,
        environment: 'production',
        clientIp: '198.51.100.11',
      }),
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
  });

  it('fences a pre-rotation lookup released before its deadline while admitting the replacement key', async () => {
    const clock = controlledClock(Date.now());
    const key = await seedApiKey();
    const {
      storeA,
      authenticatorA,
      authenticatorB,
      barrierRepoA,
      rotateUseCase,
    } = buildActors();
    const fillTicketSpy = jest.spyOn(storeA, 'beginPositiveFill');
    const barrier = barrierRepoA.holdNextLookup();

    const preRotationAuth = authenticatorA.authenticate({
      value: key.raw,
      environment: 'production',
      clientIp: '198.51.100.12',
    });
    await barrier.started;
    const deadline = (
      fillTicketSpy.mock.results[0]?.value as ApiKeyCacheFillTicket | undefined
    )?.freshUntil as number;

    const rotated = await rotateUseCase.rotate({
      context: mutationContext(),
      userId: actorUserId,
      organizationId: ORGANIZATION_ID,
      apiKeyId: key.id,
    });

    clock.advance(5_000);
    expect(clock.now()).toBeLessThan(deadline);
    barrier.release();
    await expect(preRotationAuth).resolves.toMatchObject({ apiKeyId: key.id });

    await expect(
      authenticatorA.authenticate({
        value: key.raw,
        environment: 'production',
        clientIp: '198.51.100.12',
      }),
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
    await expect(
      authenticatorB.authenticate({
        value: key.raw,
        environment: 'production',
        clientIp: '198.51.100.13',
      }),
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
    await expect(
      authenticatorB.authenticate({
        value: rotated.apiKey,
        environment: 'production',
        clientIp: '198.51.100.13',
      }),
    ).resolves.toMatchObject({ apiKeyId: rotated.id });
  });

  it('keeps the key refused across repeated idempotent revocations', async () => {
    const key = await seedApiKey();
    const { authenticatorA, authenticatorB, revokeUseCase } = buildActors();

    await authenticatorA.authenticate({
      value: key.raw,
      environment: 'production',
      clientIp: '198.51.100.14',
    });
    await revokeUseCase.revoke({
      context: mutationContext(),
      userId: actorUserId,
      organizationId: ORGANIZATION_ID,
      apiKeyId: key.id,
    });
    const repeated = await revokeUseCase.revoke({
      context: mutationContext(),
      userId: actorUserId,
      organizationId: ORGANIZATION_ID,
      apiKeyId: key.id,
    });

    expect(repeated.status).toBe('revoked');
    await expect(
      authenticatorA.authenticate({
        value: key.raw,
        environment: 'production',
        clientIp: '198.51.100.14',
      }),
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
    await expect(
      authenticatorB.authenticate({
        value: key.raw,
        environment: 'production',
        clientIp: '198.51.100.15',
      }),
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
  });

  it('fences a delayed Redis cache write that reaches Redis after purge', async () => {
    const key = await seedApiKey();
    const setStarted = deferred<void>();
    const releaseSet = deferred<void>();
    const { authenticatorA, authenticatorB, revokeUseCase } = buildActors({
      beforeFencedSet: async () => {
        setStarted.resolve();
        await releaseSet.promise;
      },
    });

    const firstAuth = authenticatorA.authenticate({
      value: key.raw,
      environment: 'production',
      clientIp: '198.51.100.16',
    });
    await setStarted.promise;

    await revokeUseCase.revoke({
      context: mutationContext(),
      userId: actorUserId,
      organizationId: ORGANIZATION_ID,
      apiKeyId: key.id,
    });

    releaseSet.resolve();
    await expect(firstAuth).resolves.toMatchObject({ apiKeyId: key.id });
    expect(await redisA.get(apiKeyCacheKey(key.hash))).toBeNull();

    await expect(
      authenticatorA.authenticate({
        value: key.raw,
        environment: 'production',
        clientIp: '198.51.100.16',
      }),
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
    await expect(
      authenticatorB.authenticate({
        value: key.raw,
        environment: 'production',
        clientIp: '198.51.100.17',
      }),
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
  });

  it('closes a second-process window on retried revocation after a failed tombstone write', async () => {
    const key = await seedApiKey();
    const controlsA: ClientControls = { failInvalidation: true };
    const { authenticatorB, revokeUseCase } = buildActors(controlsA);

    // Process B caches the active key in L1 and Redis before revocation.
    await authenticatorB.authenticate({
      value: key.raw,
      environment: 'production',
      clientIp: '198.51.100.18',
    });

    // First revocation commits in Postgres, but its tombstone write fails.
    await expect(
      revokeUseCase.revoke({
        context: mutationContext(),
        userId: actorUserId,
        organizationId: ORGANIZATION_ID,
        apiKeyId: key.id,
      }),
    ).resolves.toMatchObject({ status: 'revoked' });

    // Without the tombstone, process B still trusts its L1 copy.
    await expect(
      authenticatorB.authenticate({
        value: key.raw,
        environment: 'production',
        clientIp: '198.51.100.18',
      }),
    ).resolves.toMatchObject({ apiKeyId: key.id });

    // Retrying revocation once Redis recovers writes the tombstone and closes B's L1.
    controlsA.failInvalidation = false;
    await revokeUseCase.revoke({
      context: mutationContext(),
      userId: actorUserId,
      organizationId: ORGANIZATION_ID,
      apiKeyId: key.id,
    });

    await expect(
      authenticatorB.authenticate({
        value: key.raw,
        environment: 'production',
        clientIp: '198.51.100.18',
      }),
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
  });

  it('admits a request that joined a coalesced in-flight lookup once and fences its cache write', async () => {
    const key = await seedApiKey();
    const { authenticatorA, barrierRepoA, revokeUseCase } = buildActors();
    const barrier = barrierRepoA.holdNextLookup();

    const first = authenticatorA.authenticate({
      value: key.raw,
      environment: 'production',
      clientIp: '198.51.100.19',
    });
    await barrier.started;

    await revokeUseCase.revoke({
      context: mutationContext(),
      userId: actorUserId,
      organizationId: ORGANIZATION_ID,
      apiKeyId: key.id,
    });

    // Second concurrent miss joins the same in-flight lookup (no second Postgres read).
    const coalesced = authenticatorA.authenticate({
      value: key.raw,
      environment: 'production',
      clientIp: '198.51.100.20',
    });
    barrier.release();

    await expect(Promise.all([first, coalesced])).resolves.toHaveLength(2);
    expect(barrierRepoA.calls).toBe(1);
    expect(await redisA.get(apiKeyCacheKey(key.hash))).toBeNull();

    // Next request after the flight settles reads Postgres fresh and refuses.
    await expect(
      authenticatorA.authenticate({
        value: key.raw,
        environment: 'production',
        clientIp: '198.51.100.20',
      }),
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
    expect(barrierRepoA.calls).toBe(2);
  });

  it('refuses a second process whose L1 already holds the active record once purged', async () => {
    const key = await seedApiKey();
    const { authenticatorB, barrierRepoB, revokeUseCase } = buildActors();

    await authenticatorB.authenticate({
      value: key.raw,
      environment: 'production',
      clientIp: '198.51.100.21',
    });
    // Warm L1 hit on B before revocation uses zero Postgres reads.
    await authenticatorB.authenticate({
      value: key.raw,
      environment: 'production',
      clientIp: '198.51.100.21',
    });
    expect(barrierRepoB.calls).toBe(1);

    await revokeUseCase.revoke({
      context: mutationContext(),
      userId: actorUserId,
      organizationId: ORGANIZATION_ID,
      apiKeyId: key.id,
    });

    await expect(
      authenticatorB.authenticate({
        value: key.raw,
        environment: 'production',
        clientIp: '198.51.100.21',
      }),
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
    expect(barrierRepoB.calls).toBe(2);
  });

  it('refuses a cached key on running processes immediately after an operator CLI purge', async () => {
    const key = await seedApiKey();
    const { authenticatorA, authenticatorB } = buildActors();

    await authenticatorA.authenticate({
      value: key.raw,
      environment: 'production',
      clientIp: '198.51.100.22',
    });
    await authenticatorB.authenticate({
      value: key.raw,
      environment: 'production',
      clientIp: '198.51.100.23',
    });

    await pool.query("UPDATE api_keys SET status = 'revoked' WHERE id = $1", [
      key.id,
    ]);
    await purgeApiKeyCache(sandboxTestRedisUrl(), [key.hash]);

    await expect(
      authenticatorA.authenticate({
        value: key.raw,
        environment: 'production',
        clientIp: '198.51.100.22',
      }),
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
    await expect(
      authenticatorB.authenticate({
        value: key.raw,
        environment: 'production',
        clientIp: '198.51.100.23',
      }),
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
  });

  it('keeps admitting from L1 until its original deadline while Redis is unavailable', async () => {
    const clock = controlledClock(Date.now());
    const key = await seedApiKey();
    const controlsB: ClientControls = {};
    const { storeB, authenticatorB, revokeUseCase } = buildActors(
      {},
      controlsB,
    );
    const fillTicketSpy = jest.spyOn(storeB, 'beginPositiveFill');

    await authenticatorB.authenticate({
      value: key.raw,
      environment: 'production',
      clientIp: '198.51.100.24',
    });
    const deadline = (
      fillTicketSpy.mock.results[0]?.value as ApiKeyCacheFillTicket | undefined
    )?.freshUntil as number;

    await revokeUseCase.revoke({
      context: mutationContext(),
      userId: actorUserId,
      organizationId: ORGANIZATION_ID,
      apiKeyId: key.id,
    });

    controlsB.failReads = true;
    await expect(
      authenticatorB.authenticate({
        value: key.raw,
        environment: 'production',
        clientIp: '198.51.100.24',
      }),
    ).resolves.toMatchObject({ apiKeyId: key.id });

    clock.advance(deadline - clock.now() + 1);
    await expect(
      authenticatorB.authenticate({
        value: key.raw,
        environment: 'production',
        clientIp: '198.51.100.24',
      }),
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
  });

  it('leaves Sandbox fresh reads unaffected by a tombstone', async () => {
    const key = await seedApiKey(['sandbox']);
    const { storeA, authenticatorA, barrierRepoA } = buildActors();

    // Even with a tombstone present (e.g. after reinstate), Sandbox reads Postgres fresh.
    await storeA.delete(hashApiKey(key.raw));
    await expect(
      authenticatorA.authenticate({
        value: key.raw,
        environment: 'sandbox',
        clientIp: '198.51.100.25',
      }),
    ).resolves.toMatchObject({ apiKeyId: key.id, environment: 'sandbox' });
    await expect(
      authenticatorA.authenticate({
        value: key.raw,
        environment: 'sandbox',
        clientIp: '198.51.100.25',
      }),
    ).resolves.toMatchObject({ apiKeyId: key.id, environment: 'sandbox' });
    expect(barrierRepoA.calls).toBe(2);
  });

  it('continues serving an active key from L1 and shared Redis positive cache', async () => {
    const key = await seedApiKey();
    const { authenticatorA, authenticatorB, barrierRepoA, barrierRepoB } =
      buildActors();

    await expect(
      authenticatorA.authenticate({
        value: key.raw,
        environment: 'production',
        clientIp: '198.51.100.26',
      }),
    ).resolves.toMatchObject({ apiKeyId: key.id });
    await expect(
      authenticatorA.authenticate({
        value: key.raw,
        environment: 'production',
        clientIp: '198.51.100.26',
      }),
    ).resolves.toMatchObject({ apiKeyId: key.id });
    await expect(
      authenticatorB.authenticate({
        value: key.raw,
        environment: 'production',
        clientIp: '198.51.100.27',
      }),
    ).resolves.toMatchObject({ apiKeyId: key.id });
    await expect(
      authenticatorB.authenticate({
        value: key.raw,
        environment: 'production',
        clientIp: '198.51.100.27',
      }),
    ).resolves.toMatchObject({ apiKeyId: key.id });

    expect(barrierRepoA.calls).toBe(1);
    expect(barrierRepoB.calls).toBe(0);
  });
});
