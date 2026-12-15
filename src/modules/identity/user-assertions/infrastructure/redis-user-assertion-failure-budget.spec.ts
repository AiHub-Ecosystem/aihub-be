import {
  FakeLogger,
  FakeRedis,
  redisUnavailableCount,
} from '../../../../../test/support/identity/redis-identity.store.spec-support';
import {
  RedisUserAssertionFailureBudget,
  userAssertionFailureBudgetKey,
} from './redis-user-assertion-failure-budget';

function budget(redis: FakeRedis, logger = new FakeLogger()) {
  return {
    logger,
    port: new RedisUserAssertionFailureBudget('', redis, logger),
  };
}

describe('RedisUserAssertionFailureBudget', () => {
  it('admits up to the limit and refuses the next reservation with the reset time', async () => {
    const redis = new FakeRedis();
    const { port } = budget(redis);

    for (let attempt = 1; attempt <= 3; attempt += 1) {
      await expect(
        port.reserve({ keyId: 'ak_backend', limit: 3 }),
      ).resolves.toMatchObject({ allowed: true });
    }

    await expect(
      port.reserve({ keyId: 'ak_backend', limit: 3 }),
    ).resolves.toEqual({ allowed: false, retryAfterMs: 60_000 });
    expect(
      redis.expirations.get(userAssertionFailureBudgetKey('ak_backend')),
    ).toBe(120);

    redis.clock += 60_000;
    await expect(
      port.reserve({ keyId: 'ak_backend', limit: 3 }),
    ).resolves.toMatchObject({ allowed: true });
  });

  it('returns a released unit to the window', async () => {
    const redis = new FakeRedis();
    const { port } = budget(redis);

    const first = await port.reserve({ keyId: 'ak_backend', limit: 1 });
    expect(first.allowed).toBe(true);
    await expect(
      port.reserve({ keyId: 'ak_backend', limit: 1 }),
    ).resolves.toMatchObject({ allowed: false });

    if (!first.allowed) throw new Error('expected a reservation');
    await first.reservation.release();

    await expect(
      port.reserve({ keyId: 'ak_backend', limit: 1 }),
    ).resolves.toMatchObject({ allowed: true });
  });

  it('shares one window across instances, so the allowance does not multiply', async () => {
    const redis = new FakeRedis();
    const first = budget(redis).port;
    const second = budget(redis).port;

    await first.reserve({ keyId: 'ak_backend', limit: 2 });
    await second.reserve({ keyId: 'ak_backend', limit: 2 });

    await expect(
      first.reserve({ keyId: 'ak_backend', limit: 2 }),
    ).resolves.toMatchObject({ allowed: false });
    await expect(
      second.reserve({ keyId: 'ak_backend', limit: 2 }),
    ).resolves.toMatchObject({ allowed: false });
  });

  it('keeps each API key on its own allowance', async () => {
    const redis = new FakeRedis();
    const { port } = budget(redis);

    await port.reserve({ keyId: 'ak_one', limit: 1 });

    await expect(
      port.reserve({ keyId: 'ak_two', limit: 1 }),
    ).resolves.toMatchObject({ allowed: true });
  });

  it('fails closed and reports the seam when Redis cannot answer', async () => {
    const redis = new FakeRedis();
    redis.failWrites = true;
    const before = await redisUnavailableCount('user_assertion_failure_budget');
    const { port } = budget(redis);

    await expect(
      port.reserve({ keyId: 'ak_backend', limit: 10 }),
    ).rejects.toMatchObject({
      code: 'IDENTITY_PROVIDER_UNAVAILABLE',
      retryable: true,
    });
    expect(
      await redisUnavailableCount('user_assertion_failure_budget'),
    ).toBeGreaterThan(before);
  });

  it('refuses with no client rather than admitting unbounded work', async () => {
    const port = new RedisUserAssertionFailureBudget(
      '',
      undefined,
      new FakeLogger(),
    );

    await expect(
      port.reserve({ keyId: 'ak_backend', limit: 10 }),
    ).rejects.toMatchObject({ code: 'IDENTITY_PROVIDER_UNAVAILABLE' });
  });
});
