import { getMetrics } from '@/common/observability/metrics/metrics';
import {
  apiKeyCacheKey,
  apiKeyCacheMissKey,
} from '@/modules/identity/api-keys/application/authentication/api-key-authenticator.port';
import {
  signIdentityCacheEntry,
  verifyIdentityCacheEntry,
} from '@/modules/identity/shared/infrastructure/identity-cache-envelope';
import {
  TEST_RSA_2048_MODULUS,
  TEST_RSA_2048_MODULUS_ALT,
} from '@/modules/identity/testing/jwks-key-provider.spec-support';
import {
  DEAD_REDIS,
  FakeRedis,
  TEST_HMAC_KEY,
  createKeylessStore,
  createStore,
  integrityRejectionCount,
  record,
  redisUnavailableCount,
} from '../../../../../../test/support/identity/redis-identity.store.spec-support';
import { RedisAuthFailureCounter } from './redis-auth-failure-counter';

describe('RedisIdentityStore', () => {
  it('falls back to Postgres and a local brute-force count when Redis is unavailable', async () => {
    const store = createStore(DEAD_REDIS);
    const failures = new RedisAuthFailureCounter('', DEAD_REDIS);

    await expect(store.get('a'.repeat(64))).resolves.toBeUndefined();
    await expect(store.deleteJwks('org_acme', '1')).rejects.toThrow(
      'redis down',
    );
    // A failed read no longer becomes zero: the address keeps its local count,
    // and the lookup budget is spent locally instead of failing open (#1511).
    await expect(failures.get('203.0.113.10')).resolves.toBe(0);
    await expect(failures.recordFailure('203.0.113.10')).resolves.toBe(1);
    await expect(failures.get('203.0.113.10')).resolves.toBe(1);
    await expect(failures.consumeUncachedLookup()).resolves.toEqual({
      allowed: true,
    });
  });
  it('bypasses unsigned Redis API-key entries when the integrity key is absent', async () => {
    const redis = new FakeRedis();
    const hash = '9'.repeat(64);
    const store = createKeylessStore(redis);
    redis.values.set(`aihub:v1:key:${hash}`, JSON.stringify(record));

    await expect(store.get(hash)).resolves.toBeUndefined();
    expect(redis.getCalls).toBe(0);
    expect(redis.values.has(`aihub:v1:key:${hash}`)).toBe(true);
  });

  it('invalidates JWKS when the integrity key is absent', async () => {
    const redis = new FakeRedis();
    const reader = createKeylessStore(redis);
    const hash = '8'.repeat(64);

    await reader.set(hash, record);
    await reader.setMiss('7'.repeat(64));
    await reader.setJwks('org_local', '1', '0', {
      jwks: { keys: [{ kty: 'RSA', n: TEST_RSA_2048_MODULUS, e: 'AQAB' }] },
      freshUntil: Date.now() + 1_000,
      staleUntil: Date.now() + 60_000,
    });

    await expect(reader.get(hash)).resolves.toEqual(record);
    await expect(reader.getJwks('org_local', '1')).resolves.toMatchObject({
      generation: '0',
      entry: { jwks: { keys: [{ kty: 'RSA' }] } },
    });
    expect(redis.values.size).toBe(0);
    await reader.deleteJwks('org_local', '1');
    expect(redis.values.get('aihub:v1:jwks-generation:org_local')).toBe('1');
  });

  it('honors shared JWKS invalidation across keyless readers', async () => {
    const redis = new FakeRedis();
    const reader = createKeylessStore(redis);
    const otherReader = createKeylessStore(redis);
    const staleKey = 'aihub:v1:jwks:org_local:1:1';

    await reader.setJwks('org_local', '1', '0', {
      jwks: {
        keys: [{ kty: 'RSA', n: TEST_RSA_2048_MODULUS, e: 'AQAB' }],
      },
      freshUntil: Date.now() + 1_000,
      staleUntil: Date.now() + 60_000,
    });
    redis.values.set(staleKey, JSON.stringify({ jwks: { keys: [] } }));

    await otherReader.deleteJwks('org_local', '1');

    await expect(reader.getJwks('org_local', '1')).resolves.toEqual({
      generation: '1',
    });
    expect(redis.values.get('aihub:v1:jwks-generation:org_local')).toBe('1');
    expect(redis.values.has(staleKey)).toBe(true);
  });

  it('rejects and deletes a forged positive API-key entry', async () => {
    const before = await integrityRejectionCount('api_key');
    const redis = new FakeRedis();
    const hash = '6'.repeat(64);
    const key = `aihub:v1:key:${hash}`;
    const store = createStore(redis);
    redis.values.set(
      key,
      JSON.stringify({
        ...record,
        organizationId: 'org_attacker',
        expiresAt: null,
      }),
    );

    await expect(store.get(hash)).resolves.toBeUndefined();

    expect(redis.values.has(key)).toBe(false);
    expect(await integrityRejectionCount('api_key')).toBe(before + 1);
    const sample = (await getMetrics())
      .split('\n')
      .find((line) =>
        line.startsWith('aihub_identity_cache_integrity_rejections_total{'),
      );
    expect(sample).toContain('cache_kind="api_key"');
    expect(sample).not.toContain('org_attacker');
    expect(sample).not.toContain(hash);
  });

  it('rejects and deletes envelopes whose payload cannot be canonicalized', async () => {
    const apiRejectionsBefore = await integrityRejectionCount('api_key');
    const jwksRejectionsBefore = await integrityRejectionCount('jwks');
    const apiUnavailableBefore = await redisUnavailableCount('api_key_cache');
    const jwksUnavailableBefore = await redisUnavailableCount('jwks_cache');
    const redis = new FakeRedis();
    const positiveHash = 'c'.repeat(64);
    const missHash = 'd'.repeat(64);
    const organizationId = 'org_malformed';
    const positiveKey = apiKeyCacheKey(positiveHash);
    const missKey = apiKeyCacheMissKey(missHash);
    const jwksKey = `aihub:v1:jwks:${organizationId}:1:0`;
    redis.values.set(
      positiveKey,
      JSON.stringify({ version: 1, kind: 'api_key', mac: 'invalid' }),
    );
    redis.values.set(
      missKey,
      JSON.stringify({ version: 1, kind: 'api_key', mac: 'invalid' }),
    );
    redis.values.set(
      jwksKey,
      JSON.stringify({ version: 1, kind: 'jwks', mac: 'invalid' }),
    );
    const store = createStore(redis);

    await expect(store.get(positiveHash)).resolves.toBeUndefined();
    await expect(store.get(missHash)).resolves.toBeUndefined();
    await expect(store.getJwks(organizationId, '1')).resolves.toEqual({
      generation: '0',
    });

    expect(redis.values.has(positiveKey)).toBe(false);
    expect(redis.values.has(missKey)).toBe(false);
    expect(redis.values.has(jwksKey)).toBe(false);
    expect(await integrityRejectionCount('api_key')).toBe(
      apiRejectionsBefore + 2,
    );
    expect(await integrityRejectionCount('jwks')).toBe(
      jwksRejectionsBefore + 1,
    );
    expect(await redisUnavailableCount('api_key_cache')).toBe(
      apiUnavailableBefore,
    );
    expect(await redisUnavailableCount('jwks_cache')).toBe(
      jwksUnavailableBefore,
    );
  });

  it('rejects a signed cache entry with a nested own __proto__ key', () => {
    const cacheKey = apiKeyCacheKey('e'.repeat(64));
    const data = JSON.parse(
      '{"nested":[{"__proto__":{"polluted":true}}]}',
    ) as unknown;
    const serialized = signIdentityCacheEntry(
      TEST_HMAC_KEY,
      'api_key',
      cacheKey,
      data,
    );

    expect(
      verifyIdentityCacheEntry({
        key: TEST_HMAC_KEY,
        kind: 'api_key',
        redisKey: cacheKey,
        serialized,
      }),
    ).toEqual({ authenticated: false });
  });

  it('rejects a tampered record inside a plausible authenticated envelope', async () => {
    const redis = new FakeRedis();
    const hash = '1'.repeat(64);
    const key = `aihub:v1:key:${hash}`;
    await createStore(redis).set(hash, record);
    const serialized = redis.values.get(key);
    if (serialized === undefined)
      throw new Error('expected a signed cache entry');
    redis.values.set(key, serialized.replace('org_acme', 'org_attacker'));

    await expect(createStore(redis).get(hash)).resolves.toBeUndefined();
    expect(redis.values.has(key)).toBe(false);
  });

  it('binds API-key signatures to the exact Redis key', async () => {
    const redis = new FakeRedis();
    const source = createStore(redis);
    const originalHash = '5'.repeat(64);
    const otherHash = '4'.repeat(64);
    await source.set(originalHash, record);
    const serialized = redis.values.get(`aihub:v1:key:${originalHash}`);
    if (serialized === undefined)
      throw new Error('expected a signed cache entry');
    redis.values.set(`aihub:v1:key:${otherHash}`, serialized);

    await expect(createStore(redis).get(otherHash)).resolves.toBeUndefined();
    expect(redis.values.has(`aihub:v1:key:${otherHash}`)).toBe(false);
  });

  it('keeps a signed entry within its original deadline when Redis TTL is extended or replayed', async () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-10-20T00:00:00.000Z'));
    jest.spyOn(Math, 'random').mockReturnValue(0);
    const redis = new FakeRedis();
    const hash = '3'.repeat(64);
    const key = `aihub:v1:key:${hash}`;
    await createStore(redis).set(hash, record);
    redis.expiresAt.set(key, Date.now() + 60_000);
    jest.advanceTimersByTime(30_001);

    await expect(createStore(redis).get(hash)).resolves.toBeUndefined();
    expect(redis.values.has(key)).toBe(false);
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('lets Redis shorten a signed API-key entry but never extends its local lease', async () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-10-20T00:00:00.000Z'));
    jest.spyOn(Math, 'random').mockReturnValue(0);
    const redis = new FakeRedis();
    const hash = '2'.repeat(64);
    const key = `aihub:v1:key:${hash}`;
    await createStore(redis).set(hash, record);
    redis.expiresAt.set(key, Date.now() + 100);
    const reader = createStore(redis);

    await expect(reader.get(hash)).resolves.toEqual(record);
    jest.advanceTimersByTime(101);
    await expect(reader.get(hash)).resolves.toBeUndefined();
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('rejects a JWKS entry signed with another environment key', async () => {
    const before = await integrityRejectionCount('jwks');
    const redis = new FakeRedis();
    const attackerKey = Buffer.alloc(32, 9);
    const entry = {
      jwks: { keys: [{ kty: 'RSA', n: TEST_RSA_2048_MODULUS_ALT, e: 'AQAB' }] },
      freshUntil: Date.now() + 1_000,
      staleUntil: Date.now() + 60_000,
    };
    await createStore(redis, attackerKey).setJwks('org_acme', '1', '0', entry);

    await expect(createStore(redis).getJwks('org_acme', '1')).resolves.toEqual({
      generation: '0',
    });

    expect(redis.values.has('aihub:v1:jwks:org_acme:1:0')).toBe(false);
    expect(await integrityRejectionCount('jwks')).toBe(before + 1);
  });

  it('binds JWKS entries to the JWKS cache kind', async () => {
    const redis = new FakeRedis();
    const cacheKey = 'aihub:v1:jwks:org_acme:1:0';
    const entry = {
      jwks: { keys: [{ kty: 'RSA', n: TEST_RSA_2048_MODULUS_ALT, e: 'AQAB' }] },
      freshUntil: Date.now() + 1_000,
      staleUntil: Date.now() + 60_000,
    };
    redis.values.set(
      cacheKey,
      signIdentityCacheEntry(TEST_HMAC_KEY, 'api_key', cacheKey, entry),
    );
    redis.expiresAt.set(cacheKey, Date.now() + 60_000);

    await expect(createStore(redis).getJwks('org_acme', '1')).resolves.toEqual({
      generation: '0',
    });
    expect(redis.values.has(cacheKey)).toBe(false);
  });

  it('does not extend an authenticated JWKS stale deadline when Redis TTL is extended', async () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-10-20T00:00:00.000Z'));
    const redis = new FakeRedis();
    const cacheKey = 'aihub:v1:jwks:org_acme:1:0';
    await createStore(redis).setJwks('org_acme', '1', '0', {
      jwks: { keys: [{ kty: 'RSA', n: TEST_RSA_2048_MODULUS, e: 'AQAB' }] },
      freshUntil: Date.now() + 10_000,
      staleUntil: Date.now() + 30_000,
    });
    redis.expiresAt.set(cacheKey, Date.now() + 60_000);
    jest.advanceTimersByTime(30_001);

    await expect(createStore(redis).getJwks('org_acme', '1')).resolves.toEqual({
      generation: '0',
    });
    expect(redis.values.has(cacheKey)).toBe(false);
    jest.useRealTimers();
    jest.restoreAllMocks();
  });
});
