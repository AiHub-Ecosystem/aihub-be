import { getMetrics } from '@/common/observability/metrics/metrics';
import { apiKeyCacheMissKey } from '@/modules/identity/api-keys/application/authentication/api-key-authenticator.port';
import { signIdentityCacheEntry } from '@/modules/identity/shared/infrastructure/identity-cache-envelope';
import {
  HASH,
  HASH_2,
  RECORD,
  TEST_HMAC_KEY,
  createFakeRedis,
  makeInstance,
  seedRecord,
  skewCounts,
} from '../../../../../../test/support/identity/api-key-redis-cache.clock.spec-support';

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
