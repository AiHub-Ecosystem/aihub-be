import {
  type RedisRateLimitClient,
  RedisRateLimiter,
} from './redis-rate-limiter';

const productionRequest = {
  organizationId: 'org_backend',
  apiKeyId: 'ak_backend',
  rateLimitRpm: 2,
} as const;

const sandboxEmbedRequest = {
  ...productionRequest,
  environment: 'sandbox',
  sandboxEmbedRateLimitRpm: 120,
} as const;

function redisReply(
  organizationCount: number,
  organizationReset = 12_001,
  sandboxCount = 0,
  sandboxReset = 0,
  embedCount = 0,
  embedReset = 0,
  retryReset = 0,
): readonly number[] {
  return [
    organizationCount,
    organizationReset,
    sandboxCount,
    sandboxReset,
    embedCount,
    embedReset,
    retryReset,
  ];
}

describe('RedisRateLimiter result boundary', () => {
  it.each([
    [1, true, 1],
    [2, true, 0],
    [3, false, 0],
  ] as const)(
    'maps Organization count %i to allowance',
    async (count, allowed, remaining) => {
      const limiter = new RedisRateLimiter(
        '',
        {
          evalNumbers: async () =>
            redisReply(count, 12_001, 0, 0, 0, 0, allowed ? 0 : 12_001),
        },
        undefined,
        () => 0.999,
      );
      await expect(limiter.consume(productionRequest)).resolves.toEqual({
        allowed,
        standing: { limit: 2, remaining, resetInMs: 12_001 },
        ...(allowed ? {} : { retryAfterMs: 13_000 }),
      });
    },
  );

  it('refuses every unverifiable Redis reply', async () => {
    const invalidReplies: readonly (readonly number[])[] = [
      [],
      [1],
      [1, 0, 0, 0, 0, 0, 0],
      [1, 60_001, 0, 0, 0, 0, 0],
      [-1, 12, 0, 0, 0, 0, 0],
      [0, 12, 0, 0, 0, 0, 0],
      [1.5, 12, 0, 0, 0, 0, 0],
      [1, Number.NaN, 0, 0, 0, 0, 0],
      [1, 12, 1.5, 12, 0, 0, 0],
      [1, 12, 0, 12, 0, 0, 0],
      [1, 12, 0, 0, 1.5, 12, 0],
      [1, 12, 0, 0, 0, 12, 0],
      [1, 12, 0, 0, 0, 0, 1],
      [1, 12, 0, 0, 0, 0, 0, 1],
    ];
    for (const [index, reply] of invalidReplies.entries()) {
      let error: unknown;
      try {
        await new RedisRateLimiter(
          '',
          {
            evalNumbers: async () => reply,
          },
          undefined,
          () => 0,
        ).consume(productionRequest);
      } catch (cause) {
        error = cause;
      }
      if (error === undefined) {
        throw new Error(
          `Accepted invalid Redis reply ${index}: ${reply.join(',')}`,
        );
      }
      expect(error).toMatchObject({
        code: 'REDIS_UNAVAILABLE',
        httpStatus: 503,
        retryable: true,
        retryAfterMs: 1_000,
      });
    }
  });

  it.each([
    undefined,
    {
      evalNumbers: async () => {
        throw new Error('redis down');
      },
    },
  ])('fails closed when Redis is unavailable', async (client) => {
    await expect(
      new RedisRateLimiter('', client).consume(productionRequest),
    ).rejects.toMatchObject({ code: 'REDIS_UNAVAILABLE', retryable: true });
  });

  it('warns once per outage and reports recovery', async () => {
    const logger = { warn: jest.fn(), log: jest.fn() };
    let unavailable = true;
    const client: RedisRateLimitClient = {
      evalNumbers: async () => {
        if (unavailable) throw new Error('redis down');
        return redisReply(1);
      },
    };
    const limiter = new RedisRateLimiter('', client, logger);
    for (let index = 0; index < 2; index += 1) {
      await expect(limiter.consume(productionRequest)).rejects.toMatchObject({
        code: 'REDIS_UNAVAILABLE',
      });
    }
    expect(logger.warn).toHaveBeenCalledTimes(1);
    unavailable = false;
    await expect(limiter.consume(productionRequest)).resolves.toMatchObject({
      allowed: true,
    });
    expect(logger.log).toHaveBeenCalledTimes(1);
    unavailable = true;
    await expect(limiter.consume(productionRequest)).rejects.toMatchObject({
      code: 'REDIS_UNAVAILABLE',
    });
    expect(logger.warn).toHaveBeenCalledTimes(2);
  });

  it('does not close an injected client during teardown', async () => {
    const quit = jest.fn();
    const client = { evalNumbers: async () => redisReply(1), quit };
    await new RedisRateLimiter('', client).onModuleDestroy();
    expect(quit).not.toHaveBeenCalled();
  });

  it('can refuse on the Sandbox key cap while reporting the Organization standing', async () => {
    const client: RedisRateLimitClient = {
      evalNumbers: async () => redisReply(2, 12_001, 6, 20_001, 0, 0, 20_001),
    };
    const limiter = new RedisRateLimiter('', client, undefined, () => 0.5);

    await expect(
      limiter.consume({
        ...productionRequest,
        rateLimitRpm: 60,
        sandboxRateLimitRpm: 5,
      }),
    ).resolves.toEqual({
      allowed: false,
      retryAfterMs: 20_501,
      standing: { limit: 60, remaining: 58, resetInMs: 12_001 },
    });
  });

  it('can refuse on the Sandbox embed bound without spending the per-key cap', async () => {
    const client: RedisRateLimitClient = {
      evalNumbers: async () => redisReply(1, 12_001, 0, 0, 121, 30_001, 30_001),
    };
    const limiter = new RedisRateLimiter('', client, undefined, () => 0.5);

    await expect(limiter.consume(sandboxEmbedRequest)).resolves.toEqual({
      allowed: false,
      retryAfterMs: 30_501,
      standing: { limit: 2, remaining: 1, resetInMs: 12_001 },
    });
  });

  it('admits a call at the Sandbox embed bound and spends no per-key cap', async () => {
    const client: RedisRateLimitClient = {
      evalNumbers: async () => redisReply(1, 12_001, 0, 0, 120, 30_001, 0),
    };
    const limiter = new RedisRateLimiter('', client, undefined, () => 0.5);

    await expect(limiter.consume(sandboxEmbedRequest)).resolves.toEqual({
      allowed: true,
      standing: { limit: 2, remaining: 1, resetInMs: 12_001 },
    });
  });

  it('spends every session call of one key against the same embed bucket', async () => {
    const embedKeys = new Set<string>();
    const limits: string[][] = [];
    let call = 0;
    const client: RedisRateLimitClient = {
      evalNumbers: async (_script, keyCount, ...args) => {
        call += 1;
        embedKeys.add(String(args[keyCount - 1]));
        limits.push([
          String(args[keyCount + 1]),
          String(args[keyCount + 2]),
          String(args[keyCount + 4]),
        ]);
        const embedCount = 118 + call;
        return redisReply(
          1,
          12_001,
          0,
          0,
          embedCount,
          30_001,
          embedCount > 120 ? 30_001 : 0,
        );
      },
    };
    const limiter = new RedisRateLimiter('', client, undefined, () => 0.5);

    await expect(limiter.consume(sandboxEmbedRequest)).resolves.toMatchObject({
      allowed: true,
    });
    await expect(limiter.consume(sandboxEmbedRequest)).resolves.toMatchObject({
      allowed: true,
    });
    await expect(limiter.consume(sandboxEmbedRequest)).resolves.toMatchObject({
      allowed: false,
      retryAfterMs: 30_501,
    });

    expect(embedKeys).toEqual(new Set(['aihub:v2:rl:embed:ak_backend']));
    expect(limits).toEqual([
      ['2', '', '120'],
      ['2', '', '120'],
      ['2', '', '120'],
    ]);
  });
});
