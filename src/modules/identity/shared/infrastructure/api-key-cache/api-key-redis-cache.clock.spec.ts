import { apiKeyCacheKey } from '@/modules/identity/api-keys/application/authentication/api-key-authenticator.port';
import { verifyIdentityCacheEntry } from '@/modules/identity/shared/infrastructure/identity-cache-envelope';
import {
  FILL_REFUSED,
  HASH,
  RECORD,
  TEST_HMAC_KEY,
  createFakeRedis,
  makeInstance,
  metricValue,
} from '../../../../../../test/support/identity/api-key-redis-cache.clock.spec-support';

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
