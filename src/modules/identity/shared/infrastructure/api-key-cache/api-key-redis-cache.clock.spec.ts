import { getMetrics } from '@/common/observability/metrics/metrics';
import { ApiKeyAuthenticator } from '@/modules/identity/api-keys/application/authentication/api-key-authenticator';
import {
  type ApiKeyRecord,
  type ApiKeyRepositoryPort,
  type AuthFailureCounterPort,
  apiKeyCacheKey,
  apiKeyCacheMissKey,
} from '@/modules/identity/api-keys/application/authentication/api-key-authenticator.port';
import {
  signIdentityCacheEntry,
  verifyIdentityCacheEntry,
} from '@/modules/identity/shared/infrastructure/identity-cache-envelope';
import { FakeIdentityRedis } from '@/modules/identity/testing/api-key-cache-fence.spec-support';
import {
  API_KEY_CACHE_FENCED_SET_SCRIPT,
  API_KEY_CACHE_INVALIDATE_SCRIPT,
} from './api-key-cache-fence';
import { ApiKeyRedisCache } from './api-key-redis-cache';

const TEST_HMAC_KEY = Buffer.alloc(32, 0x3c);

const RECORD: ApiKeyRecord = {
  organizationId: 'org_clock',
  apiKeyId: 'ak_clock',
  organizationStatus: 'active',
  status: 'active',
  scopes: ['writing.grade'],
  entitlements: ['writing'],
  allowedEnvironments: ['production'],
  expiresAt: null,
  rateLimitRpm: 600,
  maxConcurrent: 20,
  monthlyRequestQuota: null,
  hardStopOnQuota: false,
};

const HASH = 'a'.repeat(64);
const HASH_2 = 'b'.repeat(64);

const OPEN_FAILURE_COUNTER: AuthFailureCounterPort = {
  get: () => Promise.resolve(0),
  recordFailure: () => Promise.resolve(1),
  consumeSandboxKeyLookup: () => Promise.resolve(true),
  consumeUncachedLookup: () => Promise.resolve({ allowed: true }),
};

function createFakeRedis(): FakeIdentityRedis {
  return new FakeIdentityRedis({
    invalidateScript: API_KEY_CACHE_INVALIDATE_SCRIPT,
    fencedSetScript: API_KEY_CACHE_FENCED_SET_SCRIPT,
  });
}

interface ControlledInstance {
  readonly cache: ApiKeyRedisCache;
  wallNow(): number;
  advanceWall(ms: number): void;
  advanceElapsed(ms: number): void;
}

/**
 * One process's cache with independently controlled wall and elapsed clocks.
 * The fake Redis keeps its own real-time expiry, standing in for the Redis
 * server clock that every process shares. Omitting `redis` leaves the local
 * tier alone.
 */
function makeInstance(
  redis: FakeIdentityRedis | undefined,
  wallOffsetMs = 0,
): ControlledInstance {
  let wall = Date.now() + wallOffsetMs;
  let elapsed = 1_000_000;
  const cache = new ApiKeyRedisCache(redis, TEST_HMAC_KEY, {
    wallNow: () => wall,
    elapsedNow: () => elapsed,
  });
  return {
    cache,
    wallNow: () => wall,
    advanceWall: (ms) => {
      wall += ms;
    },
    advanceElapsed: (ms) => {
      elapsed += ms;
    },
  };
}

async function metricValue(sample: string): Promise<number> {
  const line = (await getMetrics())
    .split('\n')
    .find((candidate) => candidate.startsWith(`${sample} `));
  return Number(line?.split(' ').at(-1) ?? 0);
}

const skewSample = (outcome: 'wall_ahead' | 'wall_behind') =>
  `aihub_api_key_cache_temporal_skew_total{outcome="${outcome}"}`;
const FILL_REFUSED =
  'aihub_api_key_cache_fence_refusals_total{outcome="fill_refused"}';

async function skewCounts(): Promise<{ ahead: number; behind: number }> {
  return {
    ahead: await metricValue(skewSample('wall_ahead')),
    behind: await metricValue(skewSample('wall_behind')),
  };
}

/** Writes a signed record the way an earlier writer would, with a chosen deadline. */
function seedRecord(
  redis: FakeIdentityRedis,
  hash: string,
  freshUntil: number,
  options: { readonly withExpiry?: boolean } = {},
): string {
  const key = apiKeyCacheKey(hash);
  redis.values.set(
    key,
    signIdentityCacheEntry(TEST_HMAC_KEY, 'api_key', key, {
      type: 'record',
      freshUntil,
      record: RECORD,
    }),
  );
  if (options.withExpiry !== false) {
    redis.expiresAt.set(key, Date.now() + 60_000);
  }
  return key;
}

afterEach(() => {
  jest.restoreAllMocks();
});

describe('ApiKeyRedisCache elapsed-time freshness bound', () => {
  it('serves L1 under a stable wall clock and fails open only within the elapsed bound when Redis is unavailable', async () => {
    const redis = createFakeRedis();
    const instance = makeInstance(redis);

    await instance.cache.set(HASH, RECORD, instance.cache.beginPositiveFill());
    redis.failReads = true;

    instance.advanceElapsed(29_000);
    await expect(instance.cache.get(HASH)).resolves.toEqual(RECORD);

    // Past the maximum 60 s positive bound: no stale L1 hit.
    instance.advanceElapsed(32_000);
    await expect(instance.cache.get(HASH)).resolves.toBeUndefined();
  });

  it('does not extend a local entry when the wall clock moves backward before the fill', async () => {
    const redis = createFakeRedis();
    const instance = makeInstance(redis);
    const ticket = instance.cache.beginPositiveFill();

    instance.advanceWall(-300_000);
    await instance.cache.set(HASH, RECORD, ticket);
    redis.failReads = true;

    instance.advanceElapsed(29_000);
    await expect(instance.cache.get(HASH)).resolves.toEqual(RECORD);

    instance.advanceElapsed(32_000);
    await expect(instance.cache.get(HASH)).resolves.toBeUndefined();
  });

  it('does not cut a local entry short when the wall clock moves forward before the fill, and skips only the Redis write', async () => {
    const redis = createFakeRedis();
    const instance = makeInstance(redis);
    const ticket = instance.cache.beginPositiveFill();

    instance.advanceWall(300_000);
    await instance.cache.set(HASH, RECORD, ticket);
    expect(redis.values.has(apiKeyCacheKey(HASH))).toBe(false);
    redis.failReads = true;

    await expect(instance.cache.get(HASH)).resolves.toEqual(RECORD);
    instance.advanceElapsed(29_000);
    await expect(instance.cache.get(HASH)).resolves.toEqual(RECORD);
    instance.advanceElapsed(32_000);
    await expect(instance.cache.get(HASH)).resolves.toBeUndefined();
  });

  it('caps a legacy ticket without an elapsed deadline at the 60-second maximum', async () => {
    const redis = createFakeRedis();
    const instance = makeInstance(redis);

    await instance.cache.set(HASH, RECORD, {
      freshUntil: instance.wallNow() + 300_000,
      invalidationSequence: 0,
    });
    redis.failReads = true;

    instance.advanceElapsed(59_000);
    await expect(instance.cache.get(HASH)).resolves.toEqual(RECORD);
    instance.advanceElapsed(2_000);
    await expect(instance.cache.get(HASH)).resolves.toBeUndefined();
  });

  it('does not cache a legacy ticket whose wall remainder is already spent', async () => {
    const redis = createFakeRedis();
    const instance = makeInstance(redis);

    await instance.cache.set(HASH, RECORD, {
      freshUntil: instance.wallNow() - 1,
      invalidationSequence: 0,
    });

    expect(redis.values.has(apiKeyCacheKey(HASH))).toBe(false);
    redis.failReads = true;
    await expect(instance.cache.get(HASH)).resolves.toBeUndefined();
  });

  it('skips the whole fill, Redis write included, once the lookup outlived its elapsed deadline even if the wall clock stepped back meanwhile', async () => {
    const redis = createFakeRedis();
    const instance = makeInstance(redis);
    const ticket = instance.cache.beginPositiveFill();

    // The durable lookup stalls past the positive maximum while the wall
    // clock steps back: the wall remainder alone would still look fresh.
    instance.advanceElapsed(61_000);
    instance.advanceWall(-300_000);
    await instance.cache.set(HASH, RECORD, ticket);

    expect(redis.values.has(apiKeyCacheKey(HASH))).toBe(false);
    redis.failReads = true;
    await expect(instance.cache.get(HASH)).resolves.toBeUndefined();
  });

  it('bounds a negative entry by elapsed time across wall-clock steps', async () => {
    const redis = createFakeRedis();
    const instance = makeInstance(redis);

    await instance.cache.setMiss(HASH);
    instance.advanceWall(-300_000);
    instance.advanceElapsed(14_000);
    await expect(instance.cache.get(HASH)).resolves.toBeNull();

    // Past the maximum 30 s negative bound even after a forward wall step.
    instance.advanceWall(600_000);
    instance.advanceElapsed(17_000);
    redis.failReads = true;
    await expect(instance.cache.get(HASH)).resolves.toBeUndefined();
  });

  it('keeps a same-process invalidation winning over a positive entry and over a fill that began before it', async () => {
    const redis = createFakeRedis();
    const instance = makeInstance(redis);
    const preInvalidationTicket = instance.cache.beginPositiveFill();

    await instance.cache.set(HASH, RECORD, instance.cache.beginPositiveFill());
    await expect(instance.cache.get(HASH)).resolves.toEqual(RECORD);
    await instance.cache.delete(HASH);
    await instance.cache.set(HASH, RECORD, preInvalidationTicket);

    redis.failReads = true;
    await expect(instance.cache.get(HASH)).resolves.toBeUndefined();
  });

  it('keeps the 120-second local tombstone on the elapsed clock whatever the wall clock does', async () => {
    const instance = makeInstance(undefined);
    await instance.cache.delete(HASH);
    const refusedBefore = await metricValue(FILL_REFUSED);

    instance.advanceWall(-3_600_000);
    instance.advanceElapsed(119_000);
    await instance.cache.set(HASH, RECORD, instance.cache.beginPositiveFill());
    await expect(instance.cache.get(HASH)).resolves.toBeUndefined();
    expect(await metricValue(FILL_REFUSED)).toBe(refusedBefore + 1);

    instance.advanceElapsed(2_000);
    await instance.cache.set(HASH, RECORD, instance.cache.beginPositiveFill());
    await expect(instance.cache.get(HASH)).resolves.toEqual(RECORD);
  });

  it('keeps the Redis TTL wall-clock derived and the signed payload readable by the previous release', async () => {
    jest.spyOn(Math, 'random').mockReturnValue(0); // shortenedTtl(60) = 30 s
    const redis = createFakeRedis();
    const writer = makeInstance(redis);
    const wallAtTicket = writer.wallNow();
    const ticket = writer.cache.beginPositiveFill();

    writer.advanceWall(10_000);
    await writer.cache.set(HASH, RECORD, ticket);

    const cacheKey = apiKeyCacheKey(HASH);
    // 30 s granted at the ticket, minus the 10 s wall step before the write.
    expect(redis.expirations.get(cacheKey)).toBe(20);
    expect(
      verifyIdentityCacheEntry({
        key: TEST_HMAC_KEY,
        kind: 'api_key',
        redisKey: cacheKey,
        serialized: redis.values.get(cacheKey) ?? '',
      }),
    ).toEqual({
      authenticated: true,
      // A process-relative elapsed deadline never reaches Redis.
      data: {
        type: 'record',
        freshUntil: wallAtTicket + 30_000,
        record: { ...RECORD, expiresAt: null },
      },
    });
  });
});

describe('ApiKeyRedisCache Redis-derived local lease', () => {
  it('records no skew between processes whose wall clocks agree', async () => {
    const redis = createFakeRedis();
    const writer = makeInstance(redis);
    const reader = makeInstance(redis);
    const before = await skewCounts();

    await writer.cache.set(HASH, RECORD, writer.cache.beginPositiveFill());
    await expect(reader.cache.get(HASH)).resolves.toEqual(RECORD);

    expect(await skewCounts()).toEqual(before);
  });

  it('derives the local deadline from PTTL alone when the reader wall clock is ahead', async () => {
    jest.spyOn(Math, 'random').mockReturnValue(0); // granted lifetime: 30 s
    const redis = createFakeRedis();
    const writer = makeInstance(redis);
    const reader = makeInstance(redis, 5_000);
    const before = await skewCounts();

    await writer.cache.set(HASH, RECORD, writer.cache.beginPositiveFill());
    await expect(reader.cache.get(HASH)).resolves.toEqual(RECORD);
    expect(await skewCounts()).toEqual({
      ahead: before.ahead + 1,
      behind: before.behind,
    });

    // A lease derived from the wall remainder would be 5 s short (25 s) and
    // be gone by 29 s; the PTTL-derived one is not shortened by the offset.
    redis.failReads = true;
    reader.advanceElapsed(29_000);
    await expect(reader.cache.get(HASH)).resolves.toEqual(RECORD);
    reader.advanceElapsed(2_000);
    await expect(reader.cache.get(HASH)).resolves.toBeUndefined();
  });

  it('derives the local deadline from PTTL alone when the reader wall clock is behind', async () => {
    jest.spyOn(Math, 'random').mockReturnValue(0); // granted lifetime: 30 s
    const redis = createFakeRedis();
    const writer = makeInstance(redis);
    const reader = makeInstance(redis, -5_000);
    const before = await skewCounts();

    await writer.cache.set(HASH, RECORD, writer.cache.beginPositiveFill());
    await expect(reader.cache.get(HASH)).resolves.toEqual(RECORD);
    expect(await skewCounts()).toEqual({
      ahead: before.ahead,
      behind: before.behind + 1,
    });

    // A lease derived from the wall remainder would be 5 s long (35 s) and
    // still be served at 31 s; the PTTL-derived one ends with the 30 s grant.
    redis.failReads = true;
    reader.advanceElapsed(29_000);
    await expect(reader.cache.get(HASH)).resolves.toEqual(RECORD);
    reader.advanceElapsed(2_000);
    await expect(reader.cache.get(HASH)).resolves.toBeUndefined();
  });

  it('stops a behind-wall reader at the short PTTL, not the long signed deadline, when Redis then goes unavailable', async () => {
    jest.spyOn(Math, 'random').mockReturnValue(0); // granted lifetime: 30 s
    const redis = createFakeRedis();
    // Blue-green extremes: the writer's wall clock runs two minutes ahead,
    // the reader's two minutes behind. The signed freshUntil therefore sits
    // roughly four minutes in the reader's future while the Redis TTL the
    // writer granted is only the short 30 s.
    const writer = makeInstance(redis, 120_000);
    const reader = makeInstance(redis, -120_000);

    await writer.cache.set(HASH, RECORD, writer.cache.beginPositiveFill());
    await expect(reader.cache.get(HASH)).resolves.toEqual(RECORD);

    redis.failReads = true;
    reader.advanceElapsed(29_000);
    await expect(reader.cache.get(HASH)).resolves.toEqual(RECORD);

    // Past the PTTL-derived deadline the hit ends, even though the signed
    // wall-clock deadline is still minutes away for this reader.
    reader.advanceElapsed(2_000);
    await expect(reader.cache.get(HASH)).resolves.toBeUndefined();
  });

  it('ends a lease with the PTTL read for its key, which may outlast the fetched envelope deadline, when the key is replaced mid-read', async () => {
    const redis = createFakeRedis();
    const reader = makeInstance(redis);
    const wallAtStart = reader.wallNow();
    const key = seedRecord(redis, HASH, wallAtStart + 1_000);
    const originalPttl = redis.pttl.bind(redis);
    jest.spyOn(redis, 'pttl').mockImplementationOnce((pttlKey: string) => {
      // Another process replaces the entry between the fetch and the PTTL read.
      redis.values.set(
        key,
        signIdentityCacheEntry(TEST_HMAC_KEY, 'api_key', key, {
          type: 'record',
          freshUntil: wallAtStart + 60_000,
          record: { ...RECORD, status: 'revoked' },
        }),
      );
      redis.expiresAt.set(key, Date.now() + 5_000);
      return originalPttl(pttlKey);
    });

    // The fetched entry is served; its lease comes from the replacement's TTL.
    await expect(reader.cache.get(HASH)).resolves.toEqual(RECORD);

    // Past the fetched envelope's own 1 s deadline the lease still holds.
    reader.advanceWall(1_001);
    reader.advanceElapsed(1_001);
    await expect(reader.cache.get(HASH)).resolves.toEqual(RECORD);

    // It ends with the replacement's 5 s TTL, so the next read is a fresh one.
    reader.advanceWall(4_000);
    reader.advanceElapsed(4_000);
    await expect(reader.cache.get(HASH)).resolves.toEqual({
      ...RECORD,
      status: 'revoked',
    });
  });

  it.each([
    ['exactly one second shorter than PTTL', -1_000, undefined],
    ['over one second shorter than PTTL', -1_001, 'wall_ahead'],
    ['exactly one second longer than PTTL', 1_000, undefined],
    ['over one second longer than PTTL', 1_001, 'wall_behind'],
  ] as const)(
    'records skew only past the one-second threshold: wall remainder %s',
    async (_label, wallMinusPttlMs, outcome) => {
      const redis = createFakeRedis();
      const reader = makeInstance(redis);
      jest.spyOn(redis, 'pttl').mockResolvedValue(30_000);
      seedRecord(redis, HASH, reader.wallNow() + 30_000 + wallMinusPttlMs);
      const before = await skewCounts();

      await expect(reader.cache.get(HASH)).resolves.toEqual(RECORD);

      expect(await skewCounts()).toEqual({
        ahead: before.ahead + (outcome === 'wall_ahead' ? 1 : 0),
        behind: before.behind + (outcome === 'wall_behind' ? 1 : 0),
      });
    },
  );

  it('carries no key, hash, or Organization label on the skew metric', async () => {
    const redis = createFakeRedis();
    const reader = makeInstance(redis);
    jest.spyOn(redis, 'pttl').mockResolvedValue(30_000);
    seedRecord(redis, HASH, reader.wallNow() + 10_000);

    await reader.cache.get(HASH);

    const sample = (await getMetrics())
      .split('\n')
      .filter((line) =>
        line.startsWith('aihub_api_key_cache_temporal_skew_total'),
      );
    expect(sample).toHaveLength(2);
    for (const line of sample) {
      expect(line).toMatch(/^[^{]+\{outcome="wall_(?:ahead|behind)"\} \d+$/);
      expect(line).not.toContain(HASH);
      expect(line).not.toContain(RECORD.organizationId);
    }
  });

  it('never stretches a Redis-derived lease past the positive maximum when a wall step inflated the Redis TTL', async () => {
    const redis = createFakeRedis();
    const writer = makeInstance(redis);
    // The reader shares the stepped host clock, so the signed deadline still
    // looks fresh to it and only the Redis TTL speaks for the entry.
    const reader = makeInstance(redis, -300_000);
    const ticket = writer.cache.beginPositiveFill();

    writer.advanceWall(-300_000);
    await writer.cache.set(HASH, RECORD, ticket);

    await expect(reader.cache.get(HASH)).resolves.toEqual(RECORD);
    redis.failReads = true;
    reader.advanceElapsed(59_000);
    await expect(reader.cache.get(HASH)).resolves.toEqual(RECORD);
    reader.advanceElapsed(2_000);
    await expect(reader.cache.get(HASH)).resolves.toBeUndefined();
  });

  it('caps a legacy Redis negative entry at the 30-second negative maximum however long its Redis TTL runs', async () => {
    const redis = createFakeRedis();
    const reader = makeInstance(redis);
    const missKey = apiKeyCacheMissKey(HASH);
    redis.values.set(
      missKey,
      signIdentityCacheEntry(TEST_HMAC_KEY, 'api_key', missKey, {
        type: 'miss',
        freshUntil: reader.wallNow() + 300_000,
      }),
    );
    redis.expiresAt.set(missKey, Date.now() + 300_000);

    await expect(reader.cache.get(HASH)).resolves.toBeNull();
    redis.failReads = true;
    // Advance both clocks together: the fake Redis expiry runs on the real
    // clock, so keeping the controlled wall and elapsed clocks in lockstep
    // leaves no wall-only path by which the lease could end or survive.
    reader.advanceWall(29_000);
    reader.advanceElapsed(29_000);
    await expect(reader.cache.get(HASH)).resolves.toBeNull();
    reader.advanceWall(2_000);
    reader.advanceElapsed(2_000);
    await expect(reader.cache.get(HASH)).resolves.toBeUndefined();
  });

  it('ends a Redis-derived lease with the PTTL read for its key when the key is replaced between the fetch and that read', async () => {
    const redis = createFakeRedis();
    const reader = makeInstance(redis);
    const cacheKey = seedRecord(redis, HASH, reader.wallNow() + 1_000);
    const replacement = { ...RECORD, status: 'revoked' as const };
    const readPttl = redis.pttl.bind(redis);
    let replaced = false;
    jest.spyOn(redis, 'pttl').mockImplementation((key) => {
      if (key === cacheKey && !replaced) {
        replaced = true;
        redis.values.set(
          key,
          signIdentityCacheEntry(TEST_HMAC_KEY, 'api_key', key, {
            type: 'record',
            freshUntil: reader.wallNow() + 60_000,
            record: replacement,
          }),
        );
        redis.expiresAt.set(key, Date.now() + 2_000);
      }
      return readPttl(key);
    });

    // The envelope fetched before the replacement is what the caller gets...
    await expect(reader.cache.get(HASH)).resolves.toEqual(RECORD);
    // ...for as long as the PTTL read for the key allows, and no longer.
    reader.advanceElapsed(2_001);
    await expect(reader.cache.get(HASH)).resolves.toEqual(replacement);
  });

  it('treats a Redis entry with no expiry (PTTL -1) as a miss and removes it, without recording temporal skew', async () => {
    const redis = createFakeRedis();
    const reader = makeInstance(redis);
    const key = seedRecord(redis, HASH, reader.wallNow() + 60_000, {
      withExpiry: false,
    });
    const before = await skewCounts();

    await expect(reader.cache.get(HASH)).resolves.toBeUndefined();
    expect(redis.values.has(key)).toBe(false);
    // A missing expiry is a temporal expiry failure, never clock skew.
    expect(await skewCounts()).toEqual(before);
  });

  it('treats a Redis entry that vanished before PTTL (PTTL -2) as a miss and removes it, without recording temporal skew', async () => {
    const redis = createFakeRedis();
    const reader = makeInstance(redis);
    const key = seedRecord(redis, HASH_2, reader.wallNow() + 60_000);
    jest.spyOn(redis, 'pttl').mockResolvedValue(-2);
    const before = await skewCounts();

    await expect(reader.cache.get(HASH_2)).resolves.toBeUndefined();
    expect(redis.values.has(key)).toBe(false);
    expect(await skewCounts()).toEqual(before);
  });
});

/** Durable key state whose first lookup can step the wall clock mid-flight. */
class SteppingRepository implements ApiKeyRepositoryPort {
  calls = 0;
  durable: ApiKeyRecord | null = RECORD;

  constructor(private readonly duringFirstLookup: () => void = () => {}) {}

  findByHash(): Promise<ApiKeyRecord | null> {
    this.calls += 1;
    if (this.calls === 1) this.duringFirstLookup();
    return Promise.resolve(this.durable);
  }

  touchLastUsed(): Promise<void> {
    return Promise.resolve();
  }
}

describe('ApiKeyAuthenticator over the elapsed-bound cache', () => {
  const credentials = {
    value: `aihub_sk_${'C'.repeat(43)}`,
    environment: 'production',
    clientIp: '203.0.113.9',
  };

  it('stops accepting a revoked key at its freshness bound after a backward wall step during the durable lookup, with Redis down', async () => {
    const redis = createFakeRedis();
    const instance = makeInstance(redis);
    const repository = new SteppingRepository(() =>
      instance.advanceWall(-300_000),
    );
    const authenticator = new ApiKeyAuthenticator(
      repository,
      instance.cache,
      OPEN_FAILURE_COUNTER,
    );

    await expect(
      authenticator.authenticate(credentials),
    ).resolves.toMatchObject({ organizationId: RECORD.organizationId });
    redis.failReads = true;
    repository.durable = { ...RECORD, status: 'revoked' };

    // Inside the bound the cached decision is still honoured (ADR-0006).
    instance.advanceElapsed(29_000);
    await expect(
      authenticator.authenticate(credentials),
    ).resolves.toMatchObject({ organizationId: RECORD.organizationId });
    expect(repository.calls).toBe(1);

    // Past the 60 s maximum the revocation must be observed.
    instance.advanceElapsed(32_000);
    await expect(authenticator.authenticate(credentials)).rejects.toMatchObject(
      { code: 'UNAUTHORIZED' },
    );
    expect(repository.calls).toBe(2);
  });

  it('rejects a cached record once its durable expiry passes, even while cache freshness remains', async () => {
    const redis = createFakeRedis();
    let wallMs = Date.now();
    const cache = new ApiKeyRedisCache(redis, TEST_HMAC_KEY, {
      wallNow: () => wallMs,
      elapsedNow: () => 1_000_000,
    });
    const repository = new SteppingRepository();
    repository.durable = { ...RECORD, expiresAt: new Date(wallMs + 10_000) };
    const authenticator = new ApiKeyAuthenticator(
      repository,
      cache,
      OPEN_FAILURE_COUNTER,
      () => new Date(wallMs),
    );

    await expect(
      authenticator.authenticate(credentials),
    ).resolves.toMatchObject({ organizationId: RECORD.organizationId });

    // The durable expiry passes while the cache entry stays fresh: the cached
    // record is refused without another repository lookup.
    wallMs += 11_000;
    await expect(authenticator.authenticate(credentials)).rejects.toMatchObject(
      { code: 'UNAUTHORIZED' },
    );
    expect(repository.calls).toBe(1);

    const metrics = await getMetrics();
    expect(metrics).not.toContain(RECORD.organizationId);
    expect(metrics).not.toContain(HASH);
  });
});
