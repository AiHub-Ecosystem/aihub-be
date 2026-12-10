import {
  beginShutdown,
  waitForBackgroundWork,
} from '@/common/http/runtime/background-work-drain';
import {
  backgroundDrainMs,
  largestRequestTimeoutMs,
} from '@/common/http/runtime/shutdown-budget';
import {
  FailingRedis,
  FakeLogger,
  FakeRedis,
} from '../../../../../test/support/gateway/redis-concurrency-limiter.spec-support';
import {
  CONCURRENCY_STALE_LEASE_MS,
  type RedisConcurrencyClient,
  RedisConcurrencyLimiter,
} from './redis-concurrency-limiter';

describe('RedisConcurrencyLimiter', () => {
  it('logs one outage and one recovery without exposing request identifiers', async () => {
    const logger = new FakeLogger();
    const failing = new FailingRedis();
    const healthy = new FakeRedis();
    let current: RedisConcurrencyClient = failing;
    const limiter = new RedisConcurrencyLimiter(
      {
        eval: (
          script: string,
          numberOfKeys: number,
          ...args: readonly (string | number)[]
        ) => current.eval(script, numberOfKeys, ...args),
      },
      logger,
    );

    await expect(
      limiter.acquire({
        organizationId: 'org_secret',
        maxConcurrent: 1,
        requestId: 'req_secret',
      }),
    ).rejects.toMatchObject({ code: 'REDIS_UNAVAILABLE' });
    await expect(
      limiter.acquire({
        organizationId: 'org_secret',
        maxConcurrent: 1,
        requestId: 'req_secret_2',
      }),
    ).rejects.toMatchObject({ code: 'REDIS_UNAVAILABLE' });
    expect(logger.warnings).toHaveLength(1);
    expect(JSON.stringify(logger.warnings[0])).not.toContain('org_secret');
    expect(JSON.stringify(logger.warnings[0])).not.toContain('req_secret');

    current = healthy;
    const recovered = await limiter.acquire({
      organizationId: 'org_secret',
      maxConcurrent: 1,
      requestId: 'req_secret_3',
    });
    if (!recovered.allowed) throw new Error('permit refused after recovery');
    try {
      expect(logger.logs).toHaveLength(1);
    } finally {
      await recovered.lease.release();
      await limiter.onModuleDestroy();
    }
  });

  it('keeps retrying a refused release through the stale window, then stops', async () => {
    jest.useFakeTimers();
    const redis = new FakeRedis();
    // A refused connection rejects at once, so each retry takes only its delay.
    const zrem = jest.fn(() => Promise.reject(new Error('redis down')));
    redis.zrem = zrem;
    const limiter = new RedisConcurrencyLimiter(redis);

    try {
      const decision = await limiter.acquire({
        organizationId: 'org_refused',
        maxConcurrent: 1,
        requestId: 'req_refused',
      });
      if (!decision.allowed) throw new Error('expected a concurrency lease');

      await expect(decision.lease.release()).rejects.toMatchObject({
        code: 'REDIS_UNAVAILABLE',
      });
      let drained = false;
      const drain = waitForBackgroundWork().then(() => (drained = true));

      // An attempt count sized for 400 ms timeouts gave up near 95 s.
      await jest.advanceTimersByTimeAsync(120_000);
      expect(drained).toBe(false);

      await jest.advanceTimersByTimeAsync(CONCURRENCY_STALE_LEASE_MS - 120_000);
      await expect(drain).resolves.toBe(true);
      const attemptsAtStale = zrem.mock.calls.length;
      await jest.advanceTimersByTimeAsync(10_000);
      expect(zrem).toHaveBeenCalledTimes(attemptsAtStale);
    } finally {
      await limiter.onModuleDestroy();
      jest.useRealTimers();
    }
  });

  // Keep this last: beginShutdown is one-way for the module registry.
  it('keeps retrying release recovery through the 140-second background drain, then stops inside it', async () => {
    jest.useFakeTimers();
    const redis = new FakeRedis();
    // Each ZREM fails at the command timeout, as a down Redis does.
    const zrem = jest.fn(
      () =>
        new Promise<number>((_resolve, reject) =>
          setTimeout(() => reject(new Error('redis down')), 400),
        ),
    );
    redis.zrem = zrem;
    const limiter = new RedisConcurrencyLimiter(redis);

    try {
      const decision = await limiter.acquire({
        organizationId: 'org_shutdown_budget',
        maxConcurrent: 1,
        requestId: 'req_shutdown_budget',
      });
      if (!decision.allowed) throw new Error('expected a concurrency lease');

      const release = decision.lease.release().catch((error: unknown) => error);
      await jest.advanceTimersByTimeAsync(400);
      expect(await release).toMatchObject({ code: 'REDIS_UNAVAILABLE' });
      let drained = false;
      const drain = waitForBackgroundWork().then(() => (drained = true));
      beginShutdown();

      // A release deferred until detached work settles first fails mid-drain.
      await jest.advanceTimersByTimeAsync(20_000);
      const late = await limiter.acquire({
        organizationId: 'org_shutdown_budget',
        maxConcurrent: 2,
        requestId: 'req_released_mid_drain',
      });
      if (!late.allowed) throw new Error('expected a concurrency lease');
      const lateRelease = late.lease.release().catch((error: unknown) => error);
      await jest.advanceTimersByTimeAsync(400);
      expect(await lateRelease).toMatchObject({ code: 'REDIS_UNAVAILABLE' });

      // The shutdown drain keeps retrying until the lease-removal budget.
      await jest.advanceTimersByTimeAsync(99_600);
      expect(drained).toBe(false);

      // Lease cleanup stops 15 seconds before the background drain ends.
      await jest.advanceTimersByTimeAsync(
        backgroundDrainMs(largestRequestTimeoutMs()) - 15_000 - 120_000,
      );
      expect(drained).toBe(false);
      await jest.advanceTimersByTimeAsync(15_000);
      expect(drained).toBe(true);
      await drain;
      const attemptsAtDrain = zrem.mock.calls.length;
      await jest.advanceTimersByTimeAsync(10_000);
      expect(zrem).toHaveBeenCalledTimes(attemptsAtDrain);
    } finally {
      await limiter.onModuleDestroy();
      jest.useRealTimers();
    }
  });
});
