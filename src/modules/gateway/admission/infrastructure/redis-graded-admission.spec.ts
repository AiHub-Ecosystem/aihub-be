import { AppError } from '@/common/errors/app-error';
import { stableOffsetMs } from '@/common/ids/stable-offset';
import type { GradedAdmissionRequest } from '@/modules/gateway/admission/application/graded-admission.port';
import { ORGANIZATION_RETRY_BUDGET_POLICY } from '@/modules/gateway/graded-request/application/retry-budget-policy';
import {
  GRADED_ADMISSION_SCRIPT,
  RedisGradedAdmission,
  type RedisGradedAdmissionClient,
} from './redis-graded-admission';
import {
  organizationRateLimitKey,
  sandboxApiKeyRateLimitKey,
} from './redis-rate-limiter';

class FakeRedis implements RedisGradedAdmissionClient {
  readonly calls: {
    script: string;
    numberOfKeys: number;
    args: readonly (string | number)[];
  }[] = [];
  result = 0;
  /** The Organization count the script reports alongside its result. */
  rateCount = 1;
  sandboxRateCount = 0;
  sandboxResetInMs = 0;
  retryResetInMs = 0;
  /** Results for the next calls, before falling back to `result`. */
  queued: number[] = [];
  failure: Error | undefined;

  async evalNumbers(
    script: string,
    numberOfKeys: number,
    ...args: readonly (string | number)[]
  ): Promise<readonly number[]> {
    this.calls.push({ script, numberOfKeys, args });
    if (this.failure !== undefined) throw this.failure;
    const result = this.queued.shift() ?? this.result;
    return result === 5
      ? [5, 0, 0, 0, 0, 0]
      : [
          result,
          this.rateCount,
          12_001,
          this.sandboxRateCount,
          this.sandboxResetInMs,
          this.retryResetInMs ||
            (result === 1 ? 12_001 : result === 6 ? this.sandboxResetInMs : 0),
        ];
  }
}

const NOW = 1_782_000_000_000;

const request: GradedAdmissionRequest = {
  apiKeyId: 'ak_1',
  rateLimitRpm: 60,
  organizationId: 'org_1',
  requestId: 'req_1',
  operation: 'writing.task1.grade',
  idempotencyKey: 'same-key',
  monthlyRequestQuota: 100,
  hardStopOnQuota: false,
  retryBudgetPolicy: ORGANIZATION_RETRY_BUDGET_POLICY,
};

describe('RedisGradedAdmission', () => {
  it.each([
    [],
    [0, 1],
    [0, 1, 0],
    [0, 1, 60_001],
    [0, -1, 1],
    [0, 1.5, 1],
    [0, 61, 1],
    [1, 1, 1],
    [5, 0, 1],
    [6, 1, 1],
    [0, 1, Number.NaN],
    [0, 1, 1, 1],
  ])('fails closed on an unverifiable reply %j', async (...reply) => {
    await expect(
      new RedisGradedAdmission(
        { evalNumbers: async () => reply },
        () => NOW,
        () => 0,
      ).consume(request),
    ).rejects.toMatchObject({
      code: 'REDIS_UNAVAILABLE',
      httpStatus: 503,
      retryable: true,
      retryAfterMs: 1_000,
    });
  });

  it('runs rate, retry-budget, and quota admission in one ordered script', async () => {
    const redis = new FakeRedis();
    const admission = new RedisGradedAdmission(redis, () => NOW);

    await expect(admission.consume(request)).resolves.toEqual({
      stage: 'admitted',
      rate: {
        limit: 60,
        remaining: 59,
        resetInMs: 12_001,
      },
    });

    expect(redis.calls).toHaveLength(1);
    expect(redis.calls[0]).toMatchObject({
      script: GRADED_ADMISSION_SCRIPT,
      numberOfKeys: 6,
    });
    expect(redis.calls[0]?.args.slice(0, 6)).toEqual([
      organizationRateLimitKey('org_1'),
      expect.stringMatching(/^aihub:v1:org-retry:\{[0-9a-f]{64}\}:first$/),
      expect.stringMatching(/^aihub:v1:org-retry:\{[0-9a-f]{64}\}:repeats$/),
      expect.stringMatching(/^aihub:v1:org-retry:\{[0-9a-f]{64}\}:seen$/),
      'aihub:v1:quota:org_1:2026-06',
      sandboxApiKeyRateLimitKey('ak_1'),
    ]);
    expect(redis.calls[0]?.args.slice(6)).toEqual([
      '60',
      '1',
      expect.any(String),
      'req_1',
      '10000',
      '60000',
      '120',
      '86400000',
      '86460',
      '0.1',
      '100',
      String(stableOffsetMs('org_1', 60_000)),
      '',
      String(stableOffsetMs('ak_1', 60_000)),
    ]);
  });

  it('forwards the application-owned retry-budget policy to the Lua script', async () => {
    const redis = new FakeRedis();
    const admission = new RedisGradedAdmission(redis, () => NOW);

    await admission.consume({
      ...request,
      retryBudgetPolicy: {
        seenKeyCap: 7,
        windowMs: 45_000,
        windowTtlSeconds: 90,
        retentionMs: 12_000_000,
        retentionTtlSeconds: 12_060,
        repeatAllowanceRatio: 0.25,
      },
    });

    expect(redis.calls[0]?.args.slice(10, 16)).toEqual([
      '7',
      '45000',
      '90',
      '12000000',
      '12060',
      '0.25',
    ]);
  });

  it.each([
    [1, 'rate_limit'],
    [2, 'retry_budget'],
    [3, 'quota'],
  ] as const)('maps verified policy result %i to %s', async (result, stage) => {
    const redis = new FakeRedis();
    redis.result = result;
    redis.rateCount = result === 1 ? 61 : 1;

    await expect(
      new RedisGradedAdmission(
        redis,
        () => NOW,
        () => 0.25,
      ).consume(request),
    ).resolves.toMatchObject({ stage });
  });

  it('reports what is left of the per-key window, never below zero', async () => {
    const redis = new FakeRedis();
    redis.result = 1;
    redis.rateCount = 61;

    await expect(
      new RedisGradedAdmission(redis, () => NOW).consume(request),
    ).resolves.toMatchObject({ rate: { limit: 60, remaining: 0 } });
  });

  it('refuses on the Sandbox key cap without changing the Organization standing', async () => {
    const redis = new FakeRedis();
    redis.result = 6;
    redis.rateCount = 2;
    redis.sandboxRateCount = 6;
    redis.sandboxResetInMs = 20_001;
    redis.retryResetInMs = 20_001;

    await expect(
      new RedisGradedAdmission(
        redis,
        () => NOW,
        () => 0.5,
      ).consume({
        ...request,
        rateLimitRpm: 60,
        sandboxRateLimitRpm: 5,
      }),
    ).resolves.toMatchObject({
      stage: 'rate_limit',
      retryAfterMs: 20_501,
      rate: { limit: 60, remaining: 58, resetInMs: 12_001 },
    });
  });

  it('tells rate-limited callers refused in the same millisecond different instants, never before the window resets', async () => {
    const redis = new FakeRedis();
    redis.result = 1;
    redis.rateCount = 61;
    const admission = new RedisGradedAdmission(redis, () => NOW);
    const resetInMs = 12_001;

    const hints = await Promise.all(
      Array.from({ length: 20 }, async () => {
        const decision = await admission.consume(request);
        return decision.stage === 'rate_limit' ? decision.retryAfterMs : -1;
      }),
    );

    expect(new Set(hints).size).toBeGreaterThan(1);
    for (const hint of hints) {
      expect(hint).toBeGreaterThanOrEqual(resetInMs);
      expect(hint).toBeLessThan(resetInMs + 1_000);
    }
  });

  it('does not run retry-budget or quota checks for an unkeyed, unlimited request', async () => {
    const redis = new FakeRedis();

    await new RedisGradedAdmission(redis, () => NOW).consume({
      apiKeyId: request.apiKeyId,
      rateLimitRpm: request.rateLimitRpm,
      organizationId: request.organizationId,
      requestId: request.requestId,
      operation: 'speaking.grading',
      monthlyRequestQuota: null,
      hardStopOnQuota: false,
      retryBudgetPolicy: ORGANIZATION_RETRY_BUDGET_POLICY,
    });

    expect(redis.calls).toHaveLength(1);
    expect(redis.calls[0]?.args.slice(6)).toEqual([
      '60',
      '0',
      '',
      'req_1',
      '10000',
      '60000',
      '120',
      '86400000',
      '86460',
      '0.1',
      '',
      String(stableOffsetMs('org_1', 60_000)),
      '',
      String(stableOffsetMs('ak_1', 60_000)),
    ]);
  });

  it('reports an ambiguous Redis mutation as a retryable unavailable 503', async () => {
    const redis = new FakeRedis();
    redis.failure = new Error('command timed out');
    const admission = new RedisGradedAdmission(redis);

    await expect(admission.consume(request)).rejects.toMatchObject({
      code: 'REDIS_UNAVAILABLE',
      httpStatus: 503,
      retryable: true,
      // The hint is spread over [base, base + 1 s) (#1352).
      retryAfterMs: expect.closeTo(1_499.5, -3) as unknown,
    });
    expect(redis.calls).toHaveLength(1);
  });

  it('rebuilds a missing quota counter from durable usage, then admits through the quota check', async () => {
    const redis = new FakeRedis();
    redis.queued = [5, 0];
    const seed = jest.fn(async () => undefined);
    const admission = new RedisGradedAdmission(
      redis,
      () => NOW,
      Math.random,
      undefined,
      { seed },
    );

    await expect(admission.consume(request)).resolves.toMatchObject({
      stage: 'admitted',
    });
    expect(seed).toHaveBeenCalledWith('org_1', new Date(NOW));
    expect(redis.calls).toHaveLength(2);
    expect(redis.calls[1]?.args).toEqual(redis.calls[0]?.args);
  });

  it.each([
    [
      'the rebuild fails',
      { seed: async () => Promise.reject(new Error('db down')) },
    ],
    ['no durable source is configured', undefined],
  ])(
    'admits without the quota check and marks it unverified when %s',
    async (_name, seeder) => {
      const redis = new FakeRedis();
      redis.queued = [5, 0];
      const admission = new RedisGradedAdmission(
        redis,
        () => NOW,
        Math.random,
        undefined,
        seeder,
      );

      await expect(admission.consume(request)).resolves.toMatchObject({
        stage: 'admitted',
        quotaUnverified: true,
      });
      expect(redis.calls).toHaveLength(2);
      expect(redis.calls[1]?.args[16]).toBe('');
    },
  );

  it('refuses a hard-stop Organization with a retryable 503 when the lost counter cannot be rebuilt', async () => {
    const redis = new FakeRedis();
    redis.queued = [5];
    const admission = new RedisGradedAdmission(
      redis,
      () => NOW,
      Math.random,
      undefined,
      { seed: async () => Promise.reject(new Error('db down')) },
    );

    await expect(
      admission.consume({ ...request, hardStopOnQuota: true }),
    ).rejects.toMatchObject({
      code: 'REDIS_UNAVAILABLE',
      httpStatus: 503,
      // The hint is spread over [base, base + 1 s) (#1352).
      retryAfterMs: expect.closeTo(1_499.5, -3) as unknown,
    });
    expect(redis.calls).toHaveLength(1);
  });

  it('reports Redis unavailability once however many requests it refuses', async () => {
    const redis = new FakeRedis();
    redis.failure = new Error('redis down');
    const logger = { warn: jest.fn(), log: jest.fn() };
    const admission = new RedisGradedAdmission(
      redis,
      () => NOW,
      Math.random,
      logger,
    );

    await expect(admission.consume(request)).rejects.toMatchObject({
      code: 'REDIS_UNAVAILABLE',
    });
    await expect(admission.consume(request)).rejects.toMatchObject({
      code: 'REDIS_UNAVAILABLE',
    });

    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.log).not.toHaveBeenCalled();
  });

  it('reports recovery once Redis answers again', async () => {
    const redis = new FakeRedis();
    redis.failure = new Error('redis timeout');
    const logger = { warn: jest.fn(), log: jest.fn() };
    const admission = new RedisGradedAdmission(
      redis,
      () => NOW,
      Math.random,
      logger,
    );

    await expect(admission.consume(request)).rejects.toMatchObject({
      code: 'REDIS_UNAVAILABLE',
    });
    redis.failure = undefined;
    await expect(admission.consume(request)).resolves.toMatchObject({
      stage: 'admitted',
    });
    await admission.consume(request);

    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.log).toHaveBeenCalledTimes(1);
  });

  it('treats an invalid counter value as unavailable rather than resetting it', async () => {
    const redis = new FakeRedis();
    redis.result = 4;
    const admission = new RedisGradedAdmission(redis);

    await expect(admission.consume(request)).rejects.toMatchObject({
      code: 'REDIS_UNAVAILABLE',
      // The hint is spread over [base, base + 1 s) (#1352).
      retryAfterMs: expect.closeTo(1_499.5, -3) as unknown,
    });
  });

  it('fails unavailable when no Redis client is configured', async () => {
    await expect(
      new RedisGradedAdmission(undefined).consume(request),
    ).rejects.toMatchObject({
      code: 'REDIS_UNAVAILABLE',
      retryable: true,
      // The hint is spread over [base, base + 1 s) (#1352).
      retryAfterMs: expect.closeTo(1_499.5, -3) as number,
    } satisfies Partial<AppError>);
  });
});
