import { AppError } from '@/common/errors/app-error';
import { AIHUB_ENVIRONMENT } from '@/common/request-context/aihub-environment';
import { REDIS_COMMAND_TIMEOUT_MS } from '@/modules/gateway/shared/infrastructure/redis-gateway.client';
import {
  FailingRedis,
  FakeRedis,
} from '../../../../../test/support/gateway/redis-concurrency-limiter.spec-support';
import {
  CONCURRENCY_RENEWAL_INTERVAL_MS,
  CONCURRENCY_STALE_LEASE_MS,
  RedisConcurrencyLimiter,
} from './redis-concurrency-limiter';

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
      environment: AIHUB_ENVIRONMENT.sandbox,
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

  it.each([
    { name: 'Production', environment: undefined, keys: 2 },
    { name: 'Sandbox', environment: 'sandbox' as const, keys: 3 },
  ])(
    'refuses an existing live member before writing in $name',
    async ({ environment, keys }) => {
      const redis = new FakeRedis();
      const limiter = new RedisConcurrencyLimiter(redis);

      const decision = await limiter.acquire({
        organizationId: 'org_acme',
        maxConcurrent: 20,
        requestId: 'req_01JCONCURRENCYDUP000000000000',
        ...(environment === undefined ? {} : { environment }),
      });

      expect(decision.allowed).toBe(true);
      const script = redis.evaluations[0]?.script ?? '';
      const existingCheck = script.indexOf("ZSCORE', KEYS[1]");
      expect(existingCheck).toBeGreaterThan(-1);
      expect(existingCheck).toBeLessThan(script.indexOf("redis.call('ZADD'"));
      expect(script).toContain("SET', KEYS[");
      expect(redis.evaluations[0]?.numberOfKeys).toBe(keys);
      if (decision.allowed) await decision.lease.release();
    },
  );
});
