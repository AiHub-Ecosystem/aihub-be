import type Redis from 'ioredis';

import { IoredisIdentityClient } from '@/modules/identity/shared/infrastructure/redis/redis-identity-client';
import { RedisIdentityStore } from '@/modules/identity/shared/infrastructure/redis/redis-identity.store';
import { openFlushedSandboxRedis } from '../shared/fixtures/flushed-sandbox-redis';

describe('Signed User Assertion replay reservations on Redis', () => {
  let redis: Redis;
  let store: RedisIdentityStore;

  beforeAll(async () => {
    redis = await openFlushedSandboxRedis();
    store = new RedisIdentityStore('', new IoredisIdentityClient(redis));
  });

  afterAll(async () => store?.onModuleDestroy());

  it('uses Redis time and atomically retains one marker through the absolute deadline', async () => {
    const [redisSeconds] = await redis.time();
    const now = await store.currentTimeSeconds();
    expect(now).toBeGreaterThanOrEqual(Number(redisSeconds));
    expect(now).toBeLessThanOrEqual(Number(redisSeconds) + 1);
    const input = {
      organizationId: 'org_replay_clock',
      environment: 'production' as const,
      jti: 'concurrent-first-use',
      expiresAtSeconds: now + 160,
    };

    const results = await Promise.all([
      store.reserve(input),
      store.reserve(input),
    ]);

    expect(results.sort()).toEqual([false, true]);
    expect(
      await redis.expiretime(
        'aihub:v1:user-assertion-replay:org_replay_clock:production:concurrent-first-use',
      ),
    ).toBe(now + 160);
    await expect(
      store.reserve({ ...input, environment: 'sandbox' }),
    ).resolves.toBe(true);
    await expect(
      store.reserve({ ...input, organizationId: 'org_other' }),
    ).resolves.toBe(true);
  });

  it('refuses a first reservation whose deadline passed after the verifier read time', async () => {
    const now = await store.currentTimeSeconds();

    await expect(
      store.reserve({
        organizationId: 'org_replay_clock',
        environment: 'production',
        jti: 'expired-before-reservation',
        expiresAtSeconds: now,
      }),
    ).resolves.toBe(false);
    expect(
      await redis.exists(
        'aihub:v1:user-assertion-replay:org_replay_clock:production:expired-before-reservation',
      ),
    ).toBe(0);
  });
});
