import { AppError } from '@/common/errors/app-error';
import { waitForBackgroundWork } from '@/common/http/runtime/background-work-drain';
import {
  COMMAND_NOT_SENT,
  FakeRedis,
} from '../../../../../test/support/gateway/redis-concurrency-limiter.spec-support';
import { readConcurrencyCleanupMetrics } from './concurrency-cleanup-metrics';
import {
  CONCURRENCY_STALE_LEASE_MS,
  LEASE_REMOVAL_RETRY_MS,
  MAX_PENDING_LEASE_REMOVALS,
  RedisConcurrencyLimiter,
} from './redis-concurrency-limiter';

describe('RedisConcurrencyLimiter', () => {
  it('leaves no cleanup work when Redis refuses the acquire before writing it', async () => {
    jest.useFakeTimers();
    const redis = new FakeRedis();
    const evalCommand = jest.fn(() =>
      Promise.reject(new Error(COMMAND_NOT_SENT)),
    );
    redis.eval = evalCommand;
    const limiter = new RedisConcurrencyLimiter(redis);

    try {
      await expect(
        limiter.acquire({
          organizationId: 'org_refused',
          maxConcurrent: 1,
          requestId: 'req_01JREFUSED00000000000000000000',
        }),
      ).rejects.toMatchObject({ code: 'REDIS_UNAVAILABLE', retryable: true });

      // Fake timers inject the clock; nothing may be scheduled or held open.
      expect(jest.getTimerCount()).toBe(0);
      await expect(waitForBackgroundWork()).resolves.toBeUndefined();
      await jest.advanceTimersByTimeAsync(CONCURRENCY_STALE_LEASE_MS);
      expect(evalCommand).toHaveBeenCalledTimes(1);
      expect(redis.removals).toEqual([]);
    } finally {
      await limiter.onModuleDestroy();
      jest.useRealTimers();
    }
  });

  it('keeps cleanup bounded under a burst of pre-write refusals', async () => {
    jest.useFakeTimers();
    const redis = new FakeRedis();
    const evalCommand = jest.fn(() =>
      Promise.reject(new Error(COMMAND_NOT_SENT)),
    );
    redis.eval = evalCommand;
    const limiter = new RedisConcurrencyLimiter(redis);

    try {
      await Promise.all(
        Array.from({ length: 100 }, (_, index) =>
          limiter
            .acquire({
              organizationId: 'org_burst',
              maxConcurrent: 1,
              requestId: 'req_01JBURST' + String(index).padStart(12, '0'),
            })
            .catch((error: unknown) => error),
        ),
      );

      expect(jest.getTimerCount()).toBe(0);
      await expect(waitForBackgroundWork()).resolves.toBeUndefined();
      await jest.advanceTimersByTimeAsync(CONCURRENCY_STALE_LEASE_MS);
      expect(evalCommand).toHaveBeenCalledTimes(100);
      expect(redis.removals).toEqual([]);
    } finally {
      await limiter.onModuleDestroy();
      jest.useRealTimers();
    }
  });

  it('still schedules cleanup when the acquire may have written its lease', async () => {
    jest.useFakeTimers();
    const redis = new FakeRedis();
    redis.eval = jest.fn(() => Promise.reject(new Error('Command timed out')));
    const limiter = new RedisConcurrencyLimiter(redis);

    try {
      await expect(
        limiter.acquire({
          organizationId: 'org_ambiguous',
          maxConcurrent: 1,
          requestId: 'req_01JAMBIGUOUS0000000000000000',
        }),
      ).rejects.toMatchObject({ code: 'REDIS_UNAVAILABLE' });
      expect(jest.getTimerCount()).toBe(1);
    } finally {
      await limiter.onModuleDestroy();
      jest.useRealTimers();
    }
  });

  it('returns retryable unavailable when releasing a permit has an ambiguous result', async () => {
    const redis = new FakeRedis();
    const zrem = jest.fn(() => Promise.reject(new Error('redis timeout')));
    redis.zrem = zrem;
    const limiter = new RedisConcurrencyLimiter(redis);
    const decision = await limiter.acquire({
      organizationId: 'org_acme',
      maxConcurrent: 1,
      requestId: 'req_release_timeout',
    });

    expect(decision.allowed).toBe(true);
    if (!decision.allowed) throw new Error('expected a concurrency lease');

    await expect(decision.lease.release()).rejects.toMatchObject({
      code: 'REDIS_UNAVAILABLE',
      httpStatus: 503,
      retryable: true,
      // The hint is spread over [base, base + 1 s) (#1352).
      retryAfterMs: expect.closeTo(1_499.5, -3) as number,
    } satisfies Partial<AppError>);
    await expect(decision.lease.release()).rejects.toMatchObject({
      code: 'REDIS_UNAVAILABLE',
    });
    expect(zrem).toHaveBeenCalledTimes(1);
    await limiter.onModuleDestroy();
  });

  it('keeps release recovery in the shutdown drain until Redis returns', async () => {
    jest.useFakeTimers();
    let available = false;
    const redis = new FakeRedis();
    const zrem = jest.fn(async () => {
      if (!available) throw new Error('redis down');
      return 1;
    });
    redis.zrem = zrem;
    const limiter = new RedisConcurrencyLimiter(redis);

    try {
      const decision = await limiter.acquire({
        organizationId: 'org_recovery',
        maxConcurrent: 1,
        requestId: 'req_recovery',
      });
      if (!decision.allowed) throw new Error('expected a concurrency lease');

      await expect(decision.lease.release()).rejects.toMatchObject({
        code: 'REDIS_UNAVAILABLE',
      });
      let drained = false;
      const drain = waitForBackgroundWork().then(() => (drained = true));
      await Promise.resolve();
      expect(drained).toBe(false);

      available = true;
      await jest.advanceTimersByTimeAsync(1_000);
      await expect(drain).resolves.toBe(true);
      expect(zrem).toHaveBeenCalledTimes(2);
    } finally {
      await limiter.onModuleDestroy();
      jest.useRealTimers();
    }
  });

  it('cancels delayed release retries before closing its Redis client', async () => {
    jest.useFakeTimers();
    const redis = new FakeRedis();
    const zrem = jest.fn(() => Promise.reject(new Error('redis down')));
    redis.zrem = zrem;
    const limiter = new RedisConcurrencyLimiter(redis);

    try {
      const decision = await limiter.acquire({
        organizationId: 'org_drain',
        maxConcurrent: 1,
        requestId: 'req_drain',
      });
      if (!decision.allowed) throw new Error('expected a concurrency lease');

      await expect(decision.lease.release()).rejects.toMatchObject({
        code: 'REDIS_UNAVAILABLE',
      });
      const drain = waitForBackgroundWork();
      await limiter.onModuleDestroy();
      await expect(drain).resolves.toBeUndefined();
      await jest.advanceTimersByTimeAsync(1_000);
      expect(zrem).toHaveBeenCalledTimes(1);
    } finally {
      await limiter.onModuleDestroy();
      jest.useRealTimers();
    }
  });

  it('shares one retry timer across a large ambiguous acquire burst', async () => {
    jest.useFakeTimers();
    const redis = new FakeRedis();
    redis.eval = jest.fn(() => Promise.reject(new Error('Command timed out')));
    const limiter = new RedisConcurrencyLimiter(redis);

    try {
      await Promise.all(
        Array.from({ length: 100 }, (_, index) =>
          limiter
            .acquire({
              organizationId: 'org_burst',
              maxConcurrent: 1,
              requestId: `req_ambiguous_${index}`,
            })
            .catch((error: unknown) => error),
        ),
      );

      expect((await readConcurrencyCleanupMetrics()).pending).toBe(100);
      expect(jest.getTimerCount()).toBe(1);
    } finally {
      await limiter.onModuleDestroy();
      jest.useRealTimers();
    }
  });

  it('keeps the backlog at its bound when ambiguous removals exceed it', async () => {
    jest.useFakeTimers();
    const redis = new FakeRedis();
    redis.eval = jest.fn(() => Promise.reject(new Error('Command timed out')));
    const limiter = new RedisConcurrencyLimiter(redis);
    const before = await readConcurrencyCleanupMetrics();

    try {
      await Promise.all(
        Array.from({ length: MAX_PENDING_LEASE_REMOVALS + 5 }, (_, index) =>
          limiter
            .acquire({
              organizationId: 'org_overload',
              maxConcurrent: 1,
              requestId: `req_overload_${index}`,
            })
            .catch((error: unknown) => error),
        ),
      );

      const after = await readConcurrencyCleanupMetrics();
      expect(after.pending).toBe(MAX_PENDING_LEASE_REMOVALS);
      expect(after.outcomes.backlog_full - before.outcomes.backlog_full).toBe(
        5,
      );
      expect(jest.getTimerCount()).toBe(1);
    } finally {
      await limiter.onModuleDestroy();
      jest.useRealTimers();
    }
  });

  it('removes every bounded lease once Redis recovers before the stale window', async () => {
    jest.useFakeTimers();
    let available = false;
    const redis = new FakeRedis();
    redis.eval = jest.fn(async () =>
      available ? 1 : Promise.reject(new Error('redis down')),
    );
    const limiter = new RedisConcurrencyLimiter(redis);

    try {
      available = true;
      const held = await limiter.acquire({
        organizationId: 'org_release_burst',
        maxConcurrent: 1,
        requestId: 'req_release_burst',
      });
      if (!held.allowed) throw new Error('expected a concurrency lease');
      available = false;
      await expect(held.lease.release()).rejects.toMatchObject({
        code: 'REDIS_UNAVAILABLE',
      });
      available = true;
      await jest.advanceTimersByTimeAsync(LEASE_REMOVAL_RETRY_MS);
      expect((await readConcurrencyCleanupMetrics()).pending).toBe(0);
    } finally {
      await limiter.onModuleDestroy();
      jest.useRealTimers();
    }
  });

  it('cancels pending cleanup on shutdown', async () => {
    jest.useFakeTimers();
    const redis = new FakeRedis();
    redis.eval = jest.fn(() => Promise.reject(new Error('Command timed out')));
    const limiter = new RedisConcurrencyLimiter(redis);

    try {
      await expect(
        limiter.acquire({
          organizationId: 'org_shutdown',
          maxConcurrent: 1,
          requestId: 'req_shutdown',
        }),
      ).rejects.toMatchObject({ code: 'REDIS_UNAVAILABLE' });
      expect((await readConcurrencyCleanupMetrics()).pending).toBe(1);
      await limiter.onModuleDestroy();
      expect((await readConcurrencyCleanupMetrics()).pending).toBe(0);
      expect(jest.getTimerCount()).toBe(0);
      const evalCalls = (redis.eval as jest.Mock).mock.calls;
      expect(evalCalls).toHaveLength(1);
    } finally {
      jest.useRealTimers();
    }
  });
});
