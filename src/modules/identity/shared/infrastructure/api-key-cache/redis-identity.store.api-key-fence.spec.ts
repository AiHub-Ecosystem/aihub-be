import { getMetrics } from '@/common/observability/metrics/metrics';
import {
  API_KEY_CACHE_TOMBSTONE_TTL_SECONDS,
  API_KEY_CACHE_TOMBSTONE_VALUE,
  type ApiKeyRecord,
  apiKeyCacheKey,
  apiKeyCacheMissKey,
  apiKeyCacheTombstoneKey,
} from '@/modules/identity/api-keys/application/api-key-authenticator.port';
import { signIdentityCacheEntry } from '@/modules/identity/shared/infrastructure/identity-cache-envelope';
import type { RedisIdentityClient } from '@/modules/identity/shared/infrastructure/redis-identity-client';
import { RedisIdentityStore } from '@/modules/identity/shared/infrastructure/redis-identity.store';
import { evalApiKeyCacheFenceScript } from '@/modules/identity/testing/api-key-cache-fence.spec-support';
import {
  API_KEY_CACHE_FENCED_SET_SCRIPT,
  API_KEY_CACHE_INVALIDATE_SCRIPT,
  invalidateApiKeyCacheInRedis,
} from './api-key-cache-fence';

const TEST_HMAC_KEY = Buffer.alloc(32, 0x3c);

const RECORD: ApiKeyRecord = {
  organizationId: 'org_fence',
  apiKeyId: 'ak_fence',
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

async function fenceRefusalCount(
  outcome: 'fill_refused' | 'stale_l1_hit_refused',
): Promise<number> {
  const line = (await getMetrics())
    .split('\n')
    .find((sample) =>
      sample.startsWith(
        `aihub_api_key_cache_fence_refusals_total{outcome="${outcome}"} `,
      ),
    );
  return Number(line?.split(' ').at(-1) ?? 0);
}

async function redisUnavailableCount(seam: string): Promise<number> {
  const line = (await getMetrics())
    .split('\n')
    .find((sample) =>
      sample.startsWith(`aihub_redis_unavailable_total{seam="${seam}"} `),
    );
  return Number(line?.split(' ').at(-1) ?? 0);
}

class FakeFenceRedis implements RedisIdentityClient {
  readonly values = new Map<string, string>();
  readonly expirations = new Map<string, number>();
  readonly expiresAt = new Map<string, number>();
  readonly mgetCalls: string[][] = [];
  readonly getKeys: string[] = [];
  failReads = false;
  failWrites = false;

  private pruneIfExpired(key: string): void {
    const expiry = this.expiresAt.get(key);
    if (expiry !== undefined && expiry <= Date.now()) {
      this.values.delete(key);
      this.expirations.delete(key);
      this.expiresAt.delete(key);
    }
  }

  get(key: string): Promise<string | null> {
    this.getKeys.push(key);
    if (this.failReads) return Promise.reject(new Error('redis down'));
    this.pruneIfExpired(key);
    return Promise.resolve(this.values.get(key) ?? null);
  }

  mget(...keys: string[]): Promise<(string | null)[]> {
    this.mgetCalls.push(keys);
    if (this.failReads) return Promise.reject(new Error('redis down'));
    return Promise.resolve(
      keys.map((key) => {
        this.pruneIfExpired(key);
        return this.values.get(key) ?? null;
      }),
    );
  }

  pttl(key: string): Promise<number> {
    this.pruneIfExpired(key);
    const expiry = this.expiresAt.get(key);
    if (expiry === undefined) {
      return Promise.resolve(this.values.has(key) ? -1 : -2);
    }
    return Promise.resolve(Math.max(-2, expiry - Date.now()));
  }

  set(
    key: string,
    value: string,
    _mode: 'EX',
    seconds: number,
    condition?: 'NX',
  ): Promise<'OK' | null> {
    if (this.failWrites) return Promise.reject(new Error('redis down'));
    this.pruneIfExpired(key);
    if (condition === 'NX' && this.values.has(key)) {
      return Promise.resolve(null);
    }
    this.values.set(key, value);
    this.expirations.set(key, seconds);
    this.expiresAt.set(key, Date.now() + seconds * 1_000);
    return Promise.resolve('OK');
  }

  async del(...keys: string[]): Promise<number> {
    if (this.failWrites) throw new Error('redis down');
    return keys.filter((key) => {
      this.expirations.delete(key);
      this.expiresAt.delete(key);
      return this.values.delete(key);
    }).length;
  }

  incr(): Promise<number> {
    return Promise.reject(new Error('not used by API-key cache'));
  }

  eval(
    script: string,
    numberOfKeys: number,
    ...args: readonly (string | number)[]
  ): Promise<number> {
    return (
      evalApiKeyCacheFenceScript(this, script, numberOfKeys, args, {
        invalidateScript: API_KEY_CACHE_INVALIDATE_SCRIPT,
        fencedSetScript: API_KEY_CACHE_FENCED_SET_SCRIPT,
        failDeletes: this.failWrites,
        failWrites: this.failWrites,
      }) ?? Promise.reject(new Error('unexpected Redis script'))
    );
  }

  expire(key: string, seconds: number): Promise<number> {
    this.expirations.set(key, seconds);
    return Promise.resolve(1);
  }

  quit(): Promise<'OK'> {
    return Promise.resolve('OK');
  }
}

describe('RedisIdentityStore API-key invalidation fence', () => {
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('refuses a Redis write in Lua while the tombstone exists and counts fill_refused', async () => {
    const before = await fenceRefusalCount('fill_refused');
    const redis = new FakeFenceRedis();
    const writer = new RedisIdentityStore('', redis, TEST_HMAC_KEY);
    const purger = new RedisIdentityStore('', redis, TEST_HMAC_KEY);
    const hash = 'a'.repeat(64);

    await purger.delete(hash);
    expect(redis.values.get(apiKeyCacheTombstoneKey(hash))).toBe(
      API_KEY_CACHE_TOMBSTONE_VALUE,
    );
    expect(redis.expirations.get(apiKeyCacheTombstoneKey(hash))).toBe(
      API_KEY_CACHE_TOMBSTONE_TTL_SECONDS,
    );

    // Writer has no local tombstone, so the Redis Lua fence is what refuses it.
    await writer.set(hash, RECORD, Date.now() + 30_000);

    expect(redis.values.has(apiKeyCacheKey(hash))).toBe(false);
    expect(await fenceRefusalCount('fill_refused')).toBe(before + 1);
    // Neither Redis outage nor stale local L1 survives the fenced write.
    redis.failReads = true;
    await expect(writer.get(hash)).resolves.toBeUndefined();
    const metrics = await getMetrics();
    expect(metrics).not.toContain(hash);
    expect(metrics).not.toContain(RECORD.organizationId);
  });

  it('fetches record and tombstone in one MGET and treats a present tombstone as a miss even when a legacy record exists', async () => {
    const redis = new FakeFenceRedis();
    const reader = new RedisIdentityStore('', redis, TEST_HMAC_KEY);
    const hash = 'b'.repeat(64);
    const cacheKey = apiKeyCacheKey(hash);
    const tombstoneKey = apiKeyCacheTombstoneKey(hash);

    // Simulate blue-green overlap: an N-1 release wrote the record while the
    // tombstone already existed.
    redis.values.set(
      cacheKey,
      signIdentityCacheEntry(TEST_HMAC_KEY, 'api_key', cacheKey, {
        type: 'record',
        freshUntil: Date.now() + 60_000,
        record: RECORD,
      }),
    );
    redis.expiresAt.set(cacheKey, Date.now() + 60_000);
    redis.values.set(tombstoneKey, API_KEY_CACHE_TOMBSTONE_VALUE);
    redis.expiresAt.set(tombstoneKey, Date.now() + 120_000);

    await expect(reader.get(hash)).resolves.toBeUndefined();
    expect(redis.mgetCalls).toEqual([[cacheKey, tombstoneKey]]);
    // L1 was not hydrated from the fenced record.
    redis.failReads = true;
    await expect(reader.get(hash)).resolves.toBeUndefined();
  });

  it('confirms no tombstone on a positive L1 hit, refuses and drops L1 when tombstoned, and counts stale_l1_hit_refused', async () => {
    const before = await fenceRefusalCount('stale_l1_hit_refused');
    const redis = new FakeFenceRedis();
    const peer = new RedisIdentityStore('', redis, TEST_HMAC_KEY);
    const purger = new RedisIdentityStore('', redis, TEST_HMAC_KEY);
    const hash = 'c'.repeat(64);

    await peer.set(hash, RECORD, Date.now() + 30_000);
    await expect(peer.get(hash)).resolves.toEqual(RECORD);
    expect(redis.getKeys).toEqual([apiKeyCacheTombstoneKey(hash)]);

    await purger.delete(hash);
    await expect(peer.get(hash)).resolves.toBeUndefined();
    expect(await fenceRefusalCount('stale_l1_hit_refused')).toBe(before + 1);

    // Dropping L1 persists even if Redis later goes down.
    redis.failReads = true;
    await expect(peer.get(hash)).resolves.toBeUndefined();
  });

  it('fails open on positive L1 hit when Redis is unavailable and records api_key_cache unavailable', async () => {
    const unavailableBefore = await redisUnavailableCount('api_key_cache');
    const refusedBefore = await fenceRefusalCount('stale_l1_hit_refused');
    const redis = new FakeFenceRedis();
    const store = new RedisIdentityStore('', redis, TEST_HMAC_KEY);
    const hash = 'd'.repeat(64);

    await store.set(hash, RECORD, Date.now() + 30_000);
    redis.failReads = true;

    await expect(store.get(hash)).resolves.toEqual(RECORD);
    expect(await redisUnavailableCount('api_key_cache')).toBe(
      unavailableBefore + 1,
    );
    expect(await fenceRefusalCount('stale_l1_hit_refused')).toBe(refusedBefore);
  });

  it('refuses a same-process fill via the local tombstone even while Redis is down, and bounds the local tombstone map', async () => {
    const before = await fenceRefusalCount('fill_refused');
    const redis = new FakeFenceRedis();
    const store = new RedisIdentityStore('', redis, TEST_HMAC_KEY);
    const oldestHash = '0'.repeat(64);

    redis.failWrites = true;
    await store.delete(oldestHash);
    await store.set(oldestHash, RECORD, Date.now() + 30_000);
    expect(await fenceRefusalCount('fill_refused')).toBe(before + 1);

    redis.failReads = true;
    await expect(store.get(oldestHash)).resolves.toBeUndefined();

    // Filling 1,024 additional tombstones evicts the oldest local tombstone so
    // the local tombstone map stays bounded at 1,024 entries.
    for (let i = 1; i <= 1_024; i += 1) {
      await store.delete(String(i).padStart(64, '0'));
    }
    redis.failWrites = false;
    redis.failReads = false;
    await store.set(oldestHash, RECORD, Date.now() + 30_000);
    await expect(store.get(oldestHash)).resolves.toEqual(RECORD);
  });

  it('keeps the 120-second tombstone active past the 60-second maximum positive deadline and allows caching once it expires', async () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-12-04T00:00:00.000Z'));
    const redis = new FakeFenceRedis();
    const purger = new RedisIdentityStore('', redis, TEST_HMAC_KEY);
    const writer = new RedisIdentityStore('', redis, TEST_HMAC_KEY);
    const hash = 'e'.repeat(64);

    const maxPositiveDeadline = Date.now() + 60_000;
    await purger.delete(hash);

    // At 60 s + 1 ms (past any positive deadline), tombstone still fences.
    jest.advanceTimersByTime(60_001);
    await writer.set(hash, RECORD, maxPositiveDeadline + 30_000);
    await purger.set(hash, RECORD, maxPositiveDeadline + 30_000);
    expect(redis.values.has(apiKeyCacheKey(hash))).toBe(false);
    await expect(writer.get(hash)).resolves.toBeUndefined();
    await expect(purger.get(hash)).resolves.toBeUndefined();

    // At 120 s total elapsed, tombstone expires and fresh caching works again.
    jest.advanceTimersByTime(60_000);
    await purger.set(hash, RECORD, Date.now() + 30_000);
    await expect(writer.get(hash)).resolves.toEqual(RECORD);
  });

  it('atomically deletes record and miss keys and sets the 120 s tombstone across batches', async () => {
    const redis = new FakeFenceRedis();
    const h1 = '1'.repeat(64);
    const h2 = '2'.repeat(64);
    redis.values.set(apiKeyCacheKey(h1), 'old-record');
    redis.values.set(apiKeyCacheMissKey(h1), 'old-miss');
    redis.values.set(apiKeyCacheKey(h2), 'old-record-2');
    redis.values.set(apiKeyCacheMissKey(h2), 'old-miss-2');

    await invalidateApiKeyCacheInRedis(
      (script, numberOfKeys, ...args) =>
        redis.eval(script, numberOfKeys, ...args),
      [h1, h2],
    );

    for (const hash of [h1, h2]) {
      expect(redis.values.has(apiKeyCacheKey(hash))).toBe(false);
      expect(redis.values.has(apiKeyCacheMissKey(hash))).toBe(false);
      expect(redis.values.get(apiKeyCacheTombstoneKey(hash))).toBe('1');
      expect(redis.expirations.get(apiKeyCacheTombstoneKey(hash))).toBe(120);
    }
  });
});
