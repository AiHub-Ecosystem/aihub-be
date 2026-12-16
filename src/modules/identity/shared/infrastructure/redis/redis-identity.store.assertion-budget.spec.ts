import {
  FakeRedis,
  createStore,
} from '../../../../../../test/support/identity/redis-identity.store.spec-support';
import {
  RedisIdentityStore,
  userAssertionFailureBudgetKey,
} from './redis-identity.store';

describe('RedisIdentityStore assertion failure budget', () => {
  it('admits up to the limit and refuses the next reservation with the reset time', async () => {
    const redis = new FakeRedis();
    const store = createStore(redis);

    for (let attempt = 1; attempt <= 3; attempt += 1) {
      await expect(
        store.reserveFailure({ keyId: 'ak_backend', limit: 3 }),
      ).resolves.toMatchObject({ allowed: true });
    }

    await expect(
      store.reserveFailure({ keyId: 'ak_backend', limit: 3 }),
    ).resolves.toEqual({ allowed: false, retryAfterMs: 60_000 });
    expect(
      redis.expirations.get(userAssertionFailureBudgetKey('ak_backend')),
    ).toBe(120);

    redis.clock += 60_000;
    await expect(
      store.reserveFailure({ keyId: 'ak_backend', limit: 3 }),
    ).resolves.toMatchObject({ allowed: true });
  });

  it('returns a released unit to the window', async () => {
    const store = createStore(new FakeRedis());

    const first = await store.reserveFailure({
      keyId: 'ak_backend',
      limit: 1,
    });
    expect(first.allowed).toBe(true);
    await expect(
      store.reserveFailure({ keyId: 'ak_backend', limit: 1 }),
    ).resolves.toMatchObject({ allowed: false });

    if (!first.allowed) throw new Error('expected a reservation');
    await first.reservation.release();

    await expect(
      store.reserveFailure({ keyId: 'ak_backend', limit: 1 }),
    ).resolves.toMatchObject({ allowed: true });
  });

  it('shares one window across instances, so the allowance does not multiply', async () => {
    const redis = new FakeRedis();
    const first = createStore(redis);
    const second = createStore(redis);

    await first.reserveFailure({ keyId: 'ak_backend', limit: 2 });
    await second.reserveFailure({ keyId: 'ak_backend', limit: 2 });

    await expect(
      first.reserveFailure({ keyId: 'ak_backend', limit: 2 }),
    ).resolves.toMatchObject({ allowed: false });
    await expect(
      second.reserveFailure({ keyId: 'ak_backend', limit: 2 }),
    ).resolves.toMatchObject({ allowed: false });
  });

  it('keeps each API key on its own allowance', async () => {
    const store = createStore(new FakeRedis());

    await store.reserveFailure({ keyId: 'ak_one', limit: 1 });

    await expect(
      store.reserveFailure({ keyId: 'ak_two', limit: 1 }),
    ).resolves.toMatchObject({ allowed: true });
  });

  it('fails closed when Redis cannot answer', async () => {
    const redis = new FakeRedis();
    redis.failWrites = true;
    const store = createStore(redis);

    await expect(
      store.reserveFailure({ keyId: 'ak_backend', limit: 10 }),
    ).rejects.toMatchObject({
      code: 'IDENTITY_PROVIDER_UNAVAILABLE',
      retryable: true,
    });
  });

  it('refuses with no client rather than admitting unbounded work', async () => {
    const store = new RedisIdentityStore('', undefined);

    await expect(
      store.reserveFailure({ keyId: 'ak_backend', limit: 10 }),
    ).rejects.toMatchObject({ code: 'IDENTITY_PROVIDER_UNAVAILABLE' });
  });
});
