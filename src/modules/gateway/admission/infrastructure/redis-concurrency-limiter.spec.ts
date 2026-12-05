import { AppError } from '@/common/errors/app-error';
import {
  beginShutdown,
  waitForBackgroundWork,
} from '@/common/http/runtime/background-work-drain';
import {
  backgroundDrainMs,
  largestRequestTimeoutMs,
} from '@/common/http/runtime/shutdown-budget';
import { REDIS_COMMAND_TIMEOUT_MS } from '@/modules/gateway/shared/infrastructure/redis-gateway.client';
import {
  CONCURRENCY_RENEWAL_INTERVAL_MS,
  CONCURRENCY_STALE_LEASE_MS,
  type RedisConcurrencyClient,
  RedisConcurrencyLimiter,
} from './redis-concurrency-limiter';

// What ioredis rejects with when the socket is not writable and the offline
// queue is off: the command never reached Redis, so no lease can exist.
const COMMAND_NOT_SENT =
  "Stream isn't writeable and enableOfflineQueue options is false";

class FakeRedis implements RedisConcurrencyClient {
  readonly evaluations: Array<{
    readonly script: string;
    readonly numberOfKeys: number;
    readonly args: readonly (string | number)[];
  }> = [];
  readonly removals: Array<{ readonly key: string; readonly member: string }> =
    [];
  nextEvaluation = 1;

  eval(
    script: string,
    numberOfKeys: number,
    ...args: readonly (string | number)[]
  ): Promise<number> {
    if (!script.includes('ZADD')) {
      const member = String(args[numberOfKeys]);
      return Promise.all(
        args
          .slice(0, numberOfKeys - 1)
          .map((key) => this.zrem(String(key), member)),
      ).then(() => 1);
    }
    this.evaluations.push({ script, numberOfKeys, args });
    return Promise.resolve(this.nextEvaluation);
  }

  zrem(key: string, member: string): Promise<number> {
    this.removals.push({ key, member });
    return Promise.resolve(1);
  }

  quit(): Promise<'OK'> {
    return Promise.resolve('OK');
  }
}

class FailingRedis implements RedisConcurrencyClient {
  eval(): Promise<number> {
    return Promise.reject(new Error('redis down'));
  }

  zrem(): Promise<number> {
    return Promise.reject(new Error('redis down'));
  }

  quit(): Promise<'OK'> {
    return Promise.resolve('OK');
  }
}

class FakeLogger {
  readonly warnings: Record<string, unknown>[] = [];
  readonly logs: Record<string, unknown>[] = [];

  warn(fields: Record<string, unknown>): void {
    this.warnings.push(fields);
  }

  log(fields: Record<string, unknown>): void {
    this.logs.push(fields);
  }
}

describe('RedisConcurrencyLimiter', () => {
  it('allows a timed-out renewal and the next attempt before either stale cutoff', () => {
    // Renewal runs through settlement irrespective of the operation budget.
    // Include the command timeout because attempts are serialized.
    const twoAttempts =
      2 * (CONCURRENCY_RENEWAL_INTERVAL_MS + REDIS_COMMAND_TIMEOUT_MS);
    expect(twoAttempts).toBeLessThan(CONCURRENCY_STALE_LEASE_MS);
    expect(twoAttempts).toBeLessThan(135_000);
  });

  it('does not close its injected Redis client during module teardown', async () => {
    const redis = new FakeRedis();
    const quit = jest.spyOn(redis, 'quit');
    const limiter = new RedisConcurrencyLimiter(redis);

    await limiter.onModuleDestroy();

    expect(quit).not.toHaveBeenCalled();
  });

  it('atomically acquires an organization lease and releases its execution member once', async () => {
    const redis = new FakeRedis();
    const limiter = new RedisConcurrencyLimiter(redis);

    const decision = await limiter.acquire({
      organizationId: 'org_acme',
      maxConcurrent: 20,
      requestId: 'req_01JCONCURRENCYLEASE0000000000',
    });

    expect(decision.allowed).toBe(true);
    if (!decision.allowed) {
      throw new Error('expected a concurrency lease');
    }
    expect(redis.evaluations).toHaveLength(1);
    const evaluation = redis.evaluations[0];
    expect(evaluation?.script).toMatch(/ZREMRANGEBYSCORE[\s\S]*EXPIRE/);
    expect(evaluation).toEqual({
      script: evaluation?.script,
      numberOfKeys: 2,
      args: [
        'aihub:v1:inflight:org_acme',
        'aihub:v1:inflight-owner:permit:["org_acme","req_01JCONCURRENCYLEASE0000000000",null]',
        '20',
        'permit:["org_acme","req_01JCONCURRENCYLEASE0000000000",null]',
        String(CONCURRENCY_STALE_LEASE_MS),
        expect.any(String),
      ],
    });

    await decision.lease.release();
    await decision.lease.release();

    expect(redis.removals).toEqual([
      {
        key: 'aihub:v1:inflight:org_acme',
        member: 'permit:["org_acme","req_01JCONCURRENCYLEASE0000000000",null]',
      },
    ]);
  });

  it('rejects an atomic acquisition with a jittered concurrency hint', async () => {
    const redis = new FakeRedis();
    redis.nextEvaluation = 0;
    const limiter = new RedisConcurrencyLimiter(redis, undefined, () => 0.5);

    await expect(
      limiter.acquire({
        organizationId: 'org_acme',
        maxConcurrent: 1,
        requestId: 'req_01JCONCURRENCYFULL000000000000',
      }),
    ).resolves.toEqual({ allowed: false, retryAfterMs: 750 });
  });

  it('tells a burst refused together different instants between 500 and 1000 ms', async () => {
    const redis = new FakeRedis();
    const limiter = new RedisConcurrencyLimiter(redis);

    const hints: number[] = [];
    for (let index = 0; index < 20; index += 1) {
      redis.nextEvaluation = 0;
      const decision = await limiter.acquire({
        organizationId: 'org_acme',
        maxConcurrent: 1,
        requestId: `req_01JCONCURRENCYFULL${String(index).padStart(12, '0')}`,
      });
      if (!decision.allowed) hints.push(decision.retryAfterMs);
    }

    expect(hints).toHaveLength(20);
    expect(new Set(hints).size).toBeGreaterThan(1);
    for (const hint of hints) {
      expect(hint).toBeGreaterThanOrEqual(500);
      expect(hint).toBeLessThan(1_000);
    }
  });

  it('atomically enforces Sandbox limits for the Organization and whole environment', async () => {
    const redis = new FakeRedis();
    const limiter = new RedisConcurrencyLimiter(redis);
    const decision = await limiter.acquire({
      organizationId: 'org_customer',
      maxConcurrent: 99,
      requestId: 'req_sandbox',
      environment: 'sandbox',
    });

    expect(decision.allowed).toBe(true);
    const evaluation = redis.evaluations[0];
    expect(evaluation?.script).toContain("ZCARD', KEYS[2]");
    expect(evaluation).toEqual({
      script: evaluation?.script,
      numberOfKeys: 3,
      args: [
        'aihub:v1:inflight:org_customer',
        'aihub:v1:inflight:sandbox',
        'aihub:v1:inflight-owner:permit:["org_customer","req_sandbox",null]',
        '1',
        '10',
        'permit:["org_customer","req_sandbox",null]',
        String(CONCURRENCY_STALE_LEASE_MS),
        expect.any(String),
      ],
    });
    if (!decision.allowed) {
      throw new Error('expected a concurrency lease');
    }
    await decision.lease.release();
    expect(redis.removals).toEqual([
      {
        key: 'aihub:v1:inflight:org_customer',
        member: 'permit:["org_customer","req_sandbox",null]',
      },
      {
        key: 'aihub:v1:inflight:sandbox',
        member: 'permit:["org_customer","req_sandbox",null]',
      },
    ]);
  });

  it('returns retryable unavailable when Redis cannot acquire a permit', async () => {
    const limiter = new RedisConcurrencyLimiter(new FailingRedis());

    await expect(
      limiter.acquire({
        organizationId: 'org_acme',
        maxConcurrent: 1,
        requestId: 'req_01JBACKSTOP00000000000000000',
      }),
    ).rejects.toMatchObject({
      code: 'REDIS_UNAVAILABLE',
      httpStatus: 503,
      retryable: true,
      // The hint is spread over [base, base + 1 s) (#1352).
      retryAfterMs: expect.closeTo(1_499.5, -3) as number,
    } satisfies Partial<AppError>);
    await limiter.onModuleDestroy();
  });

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
