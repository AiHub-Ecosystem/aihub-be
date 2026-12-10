import { ApiKeyAuthenticator } from '@/modules/identity/api-keys/application/authentication/api-key-authenticator';
import {
  apiKeyCacheKey,
  apiKeyCacheMissKey,
} from '@/modules/identity/api-keys/application/authentication/api-key-authenticator.port';
import {
  generateOrganizationApiKey,
  hashApiKey,
} from '@/modules/identity/api-keys/application/organization-api-key-generator';
import { signIdentityCacheEntry } from '@/modules/identity/shared/infrastructure/identity-cache-envelope';
import {
  DEAD_REDIS,
  FakeRedis,
  createKeylessStore,
  createStore,
  record,
  redisUnavailableCount,
} from '../../../../../../test/support/identity/redis-identity.store.spec-support';

describe('RedisIdentityStore', () => {
  it('reserves assertion replay markers once per Organization and environment', async () => {
    const redis = new FakeRedis();
    const store = createStore(redis);
    const input = {
      organizationId: 'org_acme',
      environment: 'production' as const,
      jti: 'shared-jti',
      expiresAtSeconds: Math.floor(redis.clock / 1_000) + 160,
    };

    await expect(store.reserve(input)).resolves.toBe(true);
    await expect(store.reserve(input)).resolves.toBe(false);
    await expect(
      store.reserve({ ...input, environment: 'sandbox' }),
    ).resolves.toBe(true);
    await expect(
      store.reserve({ ...input, organizationId: 'org_other' }),
    ).resolves.toBe(true);
    expect(
      redis.expirations.get(
        'aihub:v1:user-assertion-replay:org_acme:production:shared-jti',
      ),
    ).toBe(160);
  });

  it('reads the Redis clock and refuses a marker at its absolute expiry boundary', async () => {
    const redis = new FakeRedis();
    const store = createStore(redis);
    const nowSeconds = Math.floor(redis.clock / 1_000);
    const input = {
      organizationId: 'org_acme',
      environment: 'production' as const,
      jti: 'absolute-expiry',
      expiresAtSeconds: nowSeconds + 160,
    };

    await expect(store.currentTimeSeconds()).resolves.toBe(nowSeconds);
    await expect(store.reserve(input)).resolves.toBe(true);

    redis.clock = (nowSeconds + 160) * 1_000;

    await expect(store.currentTimeSeconds()).resolves.toBe(nowSeconds + 160);
    await expect(store.reserve(input)).resolves.toBe(false);
    expect(
      redis.values.has(
        'aihub:v1:user-assertion-replay:org_acme:production:absolute-expiry',
      ),
    ).toBe(false);
  });

  it('stores and reads a positive API-key cache entry with a 60-second TTL', async () => {
    const redis = new FakeRedis();
    const store = createStore(redis);

    await store.set('a'.repeat(64), record);

    await expect(store.get('a'.repeat(64))).resolves.toEqual(record);
    expect(
      redis.expirations.get(`aihub:v1:key:${'a'.repeat(64)}`),
    ).toBeLessThanOrEqual(60);
    expect(
      redis.expirations.get(`aihub:v1:key:${'a'.repeat(64)}`),
    ).toBeGreaterThanOrEqual(30);
  });

  it('keeps a positive entry within its captured freshness deadline', async () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-10-20T00:00:00.000Z'));
    try {
      const redis = new FakeRedis();
      const store = createStore(redis);
      const hash = 'a'.repeat(64);
      const freshUntil = Date.now() + 5_500;

      await store.set(hash, record, { freshUntil, invalidationSequence: 0 });
      expect(redis.expirations.get(apiKeyCacheKey(hash))).toBe(6);

      jest.advanceTimersByTime(5_501);
      await expect(store.get(hash)).resolves.toBeUndefined();
      expect(redis.values.has(apiKeyCacheKey(hash))).toBe(false);
    } finally {
      jest.useRealTimers();
      jest.restoreAllMocks();
    }
  });

  it('does not retain an entry after a stall during freshness calculation', async () => {
    let monotonicNow = 0;
    jest.spyOn(performance, 'now').mockImplementation(() => monotonicNow);
    jest.spyOn(Date, 'now').mockImplementation(() => {
      monotonicNow += 2_000;
      return 29_000;
    });

    try {
      const store = createKeylessStore(DEAD_REDIS);
      await store.set('b'.repeat(64), record, {
        freshUntil: 30_000,
        invalidationSequence: 0,
      });

      await expect(store.get('b'.repeat(64))).resolves.toBeUndefined();
    } finally {
      jest.restoreAllMocks();
    }
  });

  it('authenticates from the repository when a forged API-key cache entry is read', async () => {
    const redis = new FakeRedis();
    const store = createStore(redis);
    const apiKey = generateOrganizationApiKey().raw;
    const hash = hashApiKey(apiKey);
    const cacheKey = apiKeyCacheKey(hash);
    redis.values.set(
      cacheKey,
      signIdentityCacheEntry(Buffer.alloc(32, 8), 'api_key', cacheKey, {
        type: 'record',
        freshUntil: Date.now() + 60_000,
        record: { ...record, organizationId: 'org_forged' },
      }),
    );
    const repository = {
      findByHash: jest.fn().mockResolvedValue(record),
      touchLastUsed: jest.fn().mockResolvedValue(undefined),
    };
    const authenticator = new ApiKeyAuthenticator(repository, store, {
      get: async () => 0,
      recordFailure: async () => 1,
      consumeSandboxKeyLookup: async () => true,
      consumeUncachedLookup: async () => ({
        allowed: true,
      }),
    });

    await expect(
      authenticator.authenticate({
        value: apiKey,
        environment: 'development',
        clientIp: '198.51.100.7',
      }),
    ).resolves.toMatchObject({
      organizationId: record.organizationId,
      scopes: record.scopes,
    });

    expect(repository.findByHash).toHaveBeenCalledWith(hash);
    expect(redis.values.get(cacheKey)).not.toContain('org_forged');
  });

  it.each(['set', 'delete'] as const)(
    'counts a failed API-key cache %s once without throwing',
    async (operation) => {
      const before = await redisUnavailableCount('api_key_cache');
      const redis = new FakeRedis();
      const store = createStore(redis);
      let operationResult: Promise<void>;
      if (operation === 'set') {
        redis.failWrites = true;
        operationResult = store.set('a'.repeat(64), record);
      } else {
        redis.failDeletes = true;
        operationResult = store.delete('a'.repeat(64));
      }

      await expect(operationResult).resolves.toBeUndefined();
      expect(await redisUnavailableCount('api_key_cache')).toBe(before + 1);
    },
  );

  it('does not count successful API-key cache commands as unavailable', async () => {
    const before = await redisUnavailableCount('api_key_cache');
    const redis = new FakeRedis();
    const store = createStore(redis);

    await store.set('a'.repeat(64), record);
    await store.setMiss('b'.repeat(64));
    await store.delete('a'.repeat(64));

    expect(await redisUnavailableCount('api_key_cache')).toBe(before);
  });

  it('uses the action-specific seam when an API-key invalidation fails', async () => {
    const seam = 'api_key_cache_invalidation_revoke';
    const before = await redisUnavailableCount(seam);
    const genericBefore = await redisUnavailableCount('api_key_cache');
    const redis = new FakeRedis();
    redis.failDeletes = true;
    const store = createStore(redis);

    await expect(store.delete('a'.repeat(64), seam)).resolves.toBeUndefined();

    expect(await redisUnavailableCount(seam)).toBe(before + 1);
    expect(await redisUnavailableCount('api_key_cache')).toBe(genericBefore);
  });

  it('stores and reads a positive API-key cache entry with an expiry date', async () => {
    const redis = new FakeRedis();
    const store = createStore(redis);
    const dated = {
      ...record,
      expiresAt: new Date('2026-10-01T00:00:00.000Z'),
    };

    await store.set('c'.repeat(64), dated);

    await expect(store.get('c'.repeat(64))).resolves.toEqual(dated);
  });

  it('treats a cached entry with a malformed field as a cache miss', async () => {
    const redis = new FakeRedis();
    const store = createStore(redis);
    redis.values.set(
      `aihub:v1:key:${'d'.repeat(64)}`,
      JSON.stringify({ ...record, monthlyRequestQuota: 'nope' }),
    );

    await expect(store.get('d'.repeat(64))).resolves.toBeUndefined();
    expect(redis.values.has(`aihub:v1:key:${'d'.repeat(64)}`)).toBe(false);
  });

  it('keeps negative API-key cache entries in bounded local memory only', async () => {
    const redis = new FakeRedis();
    const store = createStore(redis);
    const hash = 'b'.repeat(64);

    jest.useFakeTimers().setSystemTime(new Date('2026-10-20T00:00:00.000Z'));
    jest.spyOn(Math, 'random').mockReturnValue(0);
    try {
      await store.setMiss(hash);

      await expect(store.get(hash)).resolves.toBeNull();
      expect(redis.values.has(apiKeyCacheMissKey(hash))).toBe(false);
      expect(redis.expirations.has(apiKeyCacheMissKey(hash))).toBe(false);
      expect(redis.getCalls).toBe(0);

      jest.advanceTimersByTime(15_001);
      await expect(store.get(hash)).resolves.toBeUndefined();
      expect(redis.mgetCalls).toBe(1);
      expect(redis.getCalls).toBe(1);
    } finally {
      jest.useRealTimers();
      jest.restoreAllMocks();
    }
  });

  it('evicts negative API-key entries at the local cache ceiling', async () => {
    const redis = new FakeRedis();
    const store = createStore(redis);
    const oldestHash = 'a'.repeat(64);

    await store.setMiss(oldestHash);
    for (let entry = 0; entry < 1_024; entry += 1) {
      await store.setMiss(String(entry).padStart(64, '0'));
    }

    await expect(store.get(oldestHash)).resolves.toBeUndefined();
    expect(redis.mgetCalls).toBe(1);
    expect(redis.getCalls).toBe(1);
    expect(
      [...redis.values.keys()].filter((key) => key.includes(':miss:')),
    ).toHaveLength(0);
  });

  it('serves API-key entries from a non-sliding local lease before Redis', async () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-10-20T00:00:00.000Z'));
    jest.spyOn(Math, 'random').mockReturnValue(0);
    const redis = new FakeRedis();
    const store = createStore(redis);
    const hash = 'f'.repeat(64);

    await store.set(hash, record);
    expect(redis.expirations.get(`aihub:v1:key:${hash}`)).toBe(30);
    await expect(store.get(hash)).resolves.toEqual(record);
    jest.advanceTimersByTime(20_000);
    await expect(store.get(hash)).resolves.toEqual(record);
    expect(redis.mgetCalls).toBe(0);
    expect(redis.getCalls).toBe(2);

    jest.advanceTimersByTime(10_001);
    await expect(store.get(hash)).resolves.toBeUndefined();
    expect(redis.mgetCalls).toBeGreaterThan(0);
  });

  it('uses a valid local API-key entry when Redis becomes unavailable', async () => {
    const redis = new FakeRedis();
    const store = createStore(redis);
    const hash = 'e'.repeat(64);
    await store.set(hash, record);
    redis.failReads = true;

    await expect(store.get(hash)).resolves.toEqual(record);
    expect(redis.mgetCalls).toBe(0);
  });

  it('purges a key from the local tier and Redis on deletion', async () => {
    const redis = new FakeRedis();
    const store = createStore(redis);
    const hash = 'c'.repeat(64);
    await store.set(hash, record);
    await expect(store.get(hash)).resolves.toEqual(record);
    expect(redis.mgetCalls).toBe(0);

    await store.delete(hash);

    expect(redis.values.has(`aihub:v1:key:${hash}`)).toBe(false);
    await expect(store.get(hash)).resolves.toBeUndefined();
    expect(redis.mgetCalls).toBe(0);
  });
});
