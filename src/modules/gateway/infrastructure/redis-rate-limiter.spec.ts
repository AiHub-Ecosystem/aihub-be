import {
  type RedisRateLimitClient,
  RedisRateLimiter,
} from './redis-rate-limiter';

describe('RedisRateLimiter result boundary', () => {
  it.each([
    [1, true, 1],
    [2, true, 0],
    [3, false, 0],
  ] as const)(
    'maps Redis count %i to allowance',
    async (count, allowed, remaining) => {
      const limiter = new RedisRateLimiter(
        '',
        {
          evalNumbers: async () => [count, 12_001],
        },
        undefined,
        () => 0.999,
      );
      await expect(
        limiter.consume({ keyId: 'ak_backend', limit: 2 }),
      ).resolves.toEqual({
        allowed,
        standing: { limit: 2, remaining, resetInMs: 12_001 },
        ...(allowed ? {} : { retryAfterMs: 13_000 }),
      });
    },
  );

  it.each([
    [],
    [1],
    [1, 0],
    [1, 60_001],
    [-1, 12],
    [0, 12],
    [1.5, 12],
    [1, Number.NaN],
    [Infinity, 12],
    [1, 12, 2],
  ])('refuses an unverifiable Redis reply %j', async (...reply) => {
    await expect(
      new RedisRateLimiter(
        '',
        {
          evalNumbers: async () => reply,
        },
        undefined,
        () => 0,
      ).consume({ keyId: 'ak_backend', limit: 2 }),
    ).rejects.toMatchObject({
      code: 'REDIS_UNAVAILABLE',
      httpStatus: 503,
      retryable: true,
      retryAfterMs: 1_000,
    });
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
      new RedisRateLimiter('', client).consume({
        keyId: 'ak_backend',
        limit: 2,
      }),
    ).rejects.toMatchObject({ code: 'REDIS_UNAVAILABLE', retryable: true });
  });

  it('warns once per outage and reports recovery', async () => {
    const logger = { warn: jest.fn(), log: jest.fn() };
    let unavailable = true;
    const client: RedisRateLimitClient = {
      evalNumbers: async () => {
        if (unavailable) throw new Error('redis down');
        return [1, 12_001];
      },
    };
    const limiter = new RedisRateLimiter('', client, logger);
    for (let index = 0; index < 2; index += 1) {
      await expect(
        limiter.consume({ keyId: 'ak_backend', limit: 2 }),
      ).rejects.toMatchObject({ code: 'REDIS_UNAVAILABLE' });
    }
    expect(logger.warn).toHaveBeenCalledTimes(1);
    unavailable = false;
    await expect(
      limiter.consume({ keyId: 'ak_backend', limit: 2 }),
    ).resolves.toMatchObject({ allowed: true });
    expect(logger.log).toHaveBeenCalledTimes(1);
    unavailable = true;
    await expect(
      limiter.consume({ keyId: 'ak_backend', limit: 2 }),
    ).rejects.toMatchObject({ code: 'REDIS_UNAVAILABLE' });
    expect(logger.warn).toHaveBeenCalledTimes(2);
  });

  it('does not close an injected client during teardown', async () => {
    const quit = jest.fn();
    const client = { evalNumbers: async () => [1, 12_001], quit };
    await new RedisRateLimiter('', client).onModuleDestroy();
    expect(quit).not.toHaveBeenCalled();
  });
});
