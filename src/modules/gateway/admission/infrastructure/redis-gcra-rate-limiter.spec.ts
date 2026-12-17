import {
  GCRA_SCRIPT_RECOVERY_MIN_BUDGET_MS,
  REDIS_GCRA_RATE_LIMIT_SCRIPT,
  REDIS_GCRA_RATE_LIMIT_SCRIPT_SHA,
  RedisGcraRateLimiter,
  type RedisGcraScriptClient,
  gcraRateLimitKey,
} from './redis-gcra-rate-limiter';

class FakeScriptClient implements RedisGcraScriptClient {
  readonly shaCalls: {
    sha: string;
    numberOfKeys: number;
    args: readonly (string | number)[];
  }[] = [];
  readonly evalCalls: {
    script: string;
    numberOfKeys: number;
    args: readonly (string | number)[];
  }[] = [];
  shaResults: (readonly number[] | Error)[] = [];
  evalResults: (readonly number[] | Error)[] = [];
  defaultSha: readonly number[] | Error = [1, 0, 4, 12_000];
  defaultEval: readonly number[] | Error = [1, 0, 4, 12_000];

  async evalShaNumbers(
    sha: string,
    numberOfKeys: number,
    ...args: readonly (string | number)[]
  ): Promise<readonly number[]> {
    this.shaCalls.push({ sha, numberOfKeys, args });
    const next = this.shaResults.shift() ?? this.defaultSha;
    if (next instanceof Error) throw next;
    return next;
  }

  async evalNumbers(
    script: string,
    numberOfKeys: number,
    ...args: readonly (string | number)[]
  ): Promise<readonly number[]> {
    this.evalCalls.push({ script, numberOfKeys, args });
    const next = this.evalResults.shift() ?? this.defaultEval;
    if (next instanceof Error) throw next;
    return next;
  }
}

const NOSCRIPT = new Error('NOSCRIPT No matching script. Please use EVAL.');

describe('RedisGcraRateLimiter result boundary', () => {
  it('maps an admitted reply to the standing contract and sends the GCRA arguments', async () => {
    const client = new FakeScriptClient();
    const limiter = new RedisGcraRateLimiter(client, () => 0.5);

    await expect(
      limiter.consume({
        organizationId: 'org_1',
        apiKeyId: 'ak_1',
        rateLimitRpm: 5,
      }),
    ).resolves.toEqual({
      allowed: true,
      standing: { limit: 5, remaining: 4, resetInMs: 12_000 },
    });

    expect(REDIS_GCRA_RATE_LIMIT_SCRIPT_SHA).toMatch(/^[0-9a-f]{40}$/u);
    expect(client.shaCalls).toEqual([
      {
        sha: REDIS_GCRA_RATE_LIMIT_SCRIPT_SHA,
        numberOfKeys: 1,
        args: [gcraRateLimitKey('org_1'), 12_000_000, 48_000_000, 1],
      },
    ]);
    expect(client.evalCalls).toHaveLength(0);
  });

  it('keeps the fixed-window jitter on a refusal and forwards a weighted cost', async () => {
    const client = new FakeScriptClient();
    client.defaultSha = [0, 12_000, 0, 12_000];
    const limiter = new RedisGcraRateLimiter(client, () => 0.5);

    await expect(
      limiter.consume({
        organizationId: 'org_1',
        apiKeyId: 'ak_1',
        rateLimitRpm: 5,
        costUnits: 3,
      }),
    ).resolves.toEqual({
      allowed: false,
      retryAfterMs: 12_500,
      standing: { limit: 5, remaining: 0, resetInMs: 12_000 },
    });
    expect(client.shaCalls[0]?.args[3]).toBe(3);

    const zero = new RedisGcraRateLimiter(client, () => 0);
    await expect(
      zero.consume({
        organizationId: 'org_1',
        apiKeyId: 'ak_1',
        rateLimitRpm: 5,
      }),
    ).resolves.toMatchObject({ retryAfterMs: 12_000 });
    const high = new RedisGcraRateLimiter(client, () => 0.999);
    await expect(
      high.consume({
        organizationId: 'org_1',
        apiKeyId: 'ak_1',
        rateLimitRpm: 5,
      }),
    ).resolves.toMatchObject({ retryAfterMs: 12_999 });
  });

  it.each([0, -1, 1.5, Number.NaN, 6])(
    'rejects an invalid request cost %p before calling Redis',
    async (costUnits) => {
      const client = new FakeScriptClient();
      await expect(
        new RedisGcraRateLimiter(client).consume({
          organizationId: 'org_1',
          apiKeyId: 'ak_1',
          rateLimitRpm: 5,
          costUnits,
        }),
      ).rejects.toThrow(RangeError);
      expect(client.shaCalls).toHaveLength(0);
    },
  );

  it('accepts the boundary values of a valid reply', async () => {
    const client = new FakeScriptClient();
    client.shaResults = [
      [1, 0, 5, 60_000],
      [0, 1, 0, 1],
    ];
    const limiter = new RedisGcraRateLimiter(client, () => 0);
    await expect(
      limiter.consume({
        organizationId: 'org_a',
        apiKeyId: 'ak_a',
        rateLimitRpm: 5,
      }),
    ).resolves.toEqual({
      allowed: true,
      standing: { limit: 5, remaining: 5, resetInMs: 60_000 },
    });
    await expect(
      limiter.consume({
        organizationId: 'org_a',
        apiKeyId: 'ak_a',
        rateLimitRpm: 5,
      }),
    ).resolves.toEqual({
      allowed: false,
      retryAfterMs: 1,
      standing: { limit: 5, remaining: 0, resetInMs: 1 },
    });
  });

  it('fails closed on every unverifiable reply', async () => {
    const invalidReplies: readonly (readonly number[])[] = [
      [],
      [1],
      [1, 0, 1],
      [1, 0, 1, 1, 1],
      [2, 0, 1, 1],
      [-1, 0, 1, 1],
      [1, 1, 1, 1],
      [0, 0, 1, 1],
      [0, -1, 1, 1],
      [1, -1, 1, 1],
      [1, 0, -1, 1],
      [1, 0, 6, 1],
      [1, 0, 1, 0],
      [1, 0, 1, 60_001],
      [1, 0, 1.5, 1],
      [1, 0, 1, 1.5],
      [1, Number.NaN, 1, 1],
      [1, 0, Number.POSITIVE_INFINITY, 1],
    ];
    for (const reply of invalidReplies) {
      const client = new FakeScriptClient();
      client.defaultSha = reply;
      await expect(
        new RedisGcraRateLimiter(client, () => 0).consume({
          organizationId: 'org_1',
          apiKeyId: 'ak_1',
          rateLimitRpm: 5,
        }),
      ).rejects.toMatchObject({
        code: 'REDIS_UNAVAILABLE',
        httpStatus: 503,
        retryable: true,
        retryAfterMs: 1_000,
      });
    }
  });

  it('fails closed when no Redis client is configured', async () => {
    await expect(
      new RedisGcraRateLimiter(undefined).consume({
        organizationId: 'org_1',
        apiKeyId: 'ak_1',
        rateLimitRpm: 5,
      }),
    ).rejects.toMatchObject({
      code: 'REDIS_UNAVAILABLE',
      httpStatus: 503,
      retryable: true,
    });
  });
});

describe('RedisGcraRateLimiter script-cache recovery', () => {
  it('recovers a confirmed NOSCRIPT with one bounded EVAL and reports nothing degraded', async () => {
    const client = new FakeScriptClient();
    client.shaResults = [NOSCRIPT];
    client.defaultEval = [1, 0, 4, 12_000];
    const logger = { warn: jest.fn(), log: jest.fn() };
    const limiter = new RedisGcraRateLimiter(
      client,
      () => 0,
      () => 0,
      logger,
    );

    await expect(
      limiter.consume({
        organizationId: 'org_1',
        apiKeyId: 'ak_1',
        rateLimitRpm: 5,
      }),
    ).resolves.toMatchObject({ allowed: true });
    expect(client.shaCalls).toHaveLength(1);
    expect(client.evalCalls).toEqual([
      {
        script: REDIS_GCRA_RATE_LIMIT_SCRIPT,
        numberOfKeys: 1,
        args: [gcraRateLimitKey('org_1'), 12_000_000, 48_000_000, 1],
      },
    ]);
    expect(logger.warn).not.toHaveBeenCalled();

    await expect(
      limiter.consume({
        organizationId: 'org_1',
        apiKeyId: 'ak_1',
        rateLimitRpm: 5,
      }),
    ).resolves.toMatchObject({ allowed: true });
    expect(client.shaCalls).toHaveLength(2);
    expect(client.evalCalls).toHaveLength(1);
  });

  it('skips recovery when the remaining deadline cannot bound one command', async () => {
    const now = 1_782_000_000_000;
    for (const remaining of [
      Number.NEGATIVE_INFINITY,
      -1,
      0,
      GCRA_SCRIPT_RECOVERY_MIN_BUDGET_MS - 1,
    ]) {
      const client = new FakeScriptClient();
      client.shaResults = [NOSCRIPT];
      await expect(
        new RedisGcraRateLimiter(
          client,
          () => 0,
          () => now,
        ).consume({
          organizationId: 'org_1',
          apiKeyId: 'ak_1',
          rateLimitRpm: 5,
          deadlineMs: now + remaining,
        }),
      ).rejects.toMatchObject({ code: 'REDIS_UNAVAILABLE' });
      expect(client.shaCalls).toHaveLength(1);
      expect(client.evalCalls).toHaveLength(0);
    }
  });

  it('recovers when the remaining deadline covers the recovery budget exactly', async () => {
    const now = 1_782_000_000_000;
    const client = new FakeScriptClient();
    client.shaResults = [NOSCRIPT];
    await expect(
      new RedisGcraRateLimiter(
        client,
        () => 0,
        () => now,
      ).consume({
        organizationId: 'org_1',
        apiKeyId: 'ak_1',
        rateLimitRpm: 5,
        deadlineMs: now + GCRA_SCRIPT_RECOVERY_MIN_BUDGET_MS,
      }),
    ).resolves.toMatchObject({ allowed: true });
    expect(client.evalCalls).toHaveLength(1);
  });

  it('fails closed when the recovery EVAL itself fails, without a second attempt', async () => {
    const client = new FakeScriptClient();
    client.shaResults = [NOSCRIPT];
    client.evalResults = [new Error('Connection is closed')];
    await expect(
      new RedisGcraRateLimiter(client, () => 0).consume({
        organizationId: 'org_1',
        apiKeyId: 'ak_1',
        rateLimitRpm: 5,
      }),
    ).rejects.toMatchObject({ code: 'REDIS_UNAVAILABLE' });
    expect(client.shaCalls).toHaveLength(1);
    expect(client.evalCalls).toHaveLength(1);
  });

  it('fails closed when a recovered EVAL returns an unverifiable reply', async () => {
    const client = new FakeScriptClient();
    client.shaResults = [NOSCRIPT];
    client.defaultEval = [1, 0, 1];
    await expect(
      new RedisGcraRateLimiter(client, () => 0).consume({
        organizationId: 'org_1',
        apiKeyId: 'ak_1',
        rateLimitRpm: 5,
      }),
    ).rejects.toMatchObject({ code: 'REDIS_UNAVAILABLE' });
    expect(client.evalCalls).toHaveLength(1);
  });

  it.each([
    new Error('Command timed out'),
    new Error('Connection is closed'),
    new Error("READONLY You can't write against a read only replica."),
  ])(
    'does not replay an ambiguous or non-NOSCRIPT failure: %s',
    async (failure) => {
      const client = new FakeScriptClient();
      client.shaResults = [failure];
      await expect(
        new RedisGcraRateLimiter(client, () => 0).consume({
          organizationId: 'org_1',
          apiKeyId: 'ak_1',
          rateLimitRpm: 5,
        }),
      ).rejects.toMatchObject({ code: 'REDIS_UNAVAILABLE' });
      expect(client.shaCalls).toHaveLength(1);
      expect(client.evalCalls).toHaveLength(0);
    },
  );
});

describe('RedisGcraRateLimiter health reporting', () => {
  it('warns once per outage and reports recovery', async () => {
    const logger = { warn: jest.fn(), log: jest.fn() };
    let unavailable = true;
    const client: RedisGcraScriptClient = {
      evalShaNumbers: async () => {
        if (unavailable) throw new Error('redis down');
        return [1, 0, 4, 12_000];
      },
      evalNumbers: async () => [1, 0, 4, 12_000],
    };
    const limiter = new RedisGcraRateLimiter(
      client,
      () => 0,
      () => 0,
      logger,
    );

    for (let index = 0; index < 2; index += 1) {
      await expect(
        limiter.consume({
          organizationId: 'org_1',
          apiKeyId: 'ak_1',
          rateLimitRpm: 5,
        }),
      ).rejects.toMatchObject({ code: 'REDIS_UNAVAILABLE' });
    }
    expect(logger.warn).toHaveBeenCalledTimes(1);

    unavailable = false;
    await expect(
      limiter.consume({
        organizationId: 'org_1',
        apiKeyId: 'ak_1',
        rateLimitRpm: 5,
      }),
    ).resolves.toMatchObject({ allowed: true });
    expect(logger.log).toHaveBeenCalledTimes(1);

    unavailable = true;
    await expect(
      limiter.consume({
        organizationId: 'org_1',
        apiKeyId: 'ak_1',
        rateLimitRpm: 5,
      }),
    ).rejects.toMatchObject({ code: 'REDIS_UNAVAILABLE' });
    expect(logger.warn).toHaveBeenCalledTimes(2);
  });
});
