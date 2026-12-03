import {
  RedisContentRateLimiter,
  hashContentRateLimitKey,
} from './redis-content-rate-limiter';

class FakeRedis {
  call:
    | { script: string; numberOfKeys: number; args: readonly string[] }
    | undefined;
  readonly counts = new Map<string, number>();
  fail = false;

  async eval(
    script: string,
    numberOfKeys: number,
    ...args: string[]
  ): Promise<unknown> {
    this.call = { script, numberOfKeys, args };
    if (this.fail) throw new Error('Redis unavailable');
    const key = args[0];
    if (key === undefined) throw new Error('Redis key is missing');
    const count = (this.counts.get(key) ?? 0) + 1;
    this.counts.set(key, count);
    return [count, 24_500];
  }

  on(): void {}

  disconnect(): void {}
}

describe('RedisContentRateLimiter', () => {
  it('shares a first-request Redis window and returns its remaining TTL', async () => {
    const redis = new FakeRedis();
    const limiter = new RedisContentRateLimiter(
      'redis://test',
      () => 1_000,
      redis,
    );
    redis.counts.set(
      `aihub:content:rate:${hashContentRateLimitKey('org_content')}`,
      120,
    );

    await expect(limiter.consume('org_content')).resolves.toEqual({
      allowed: false,
      retryAfterMs: 24_500,
    });

    const hashedOrganization = hashContentRateLimitKey('org_content');
    expect(hashedOrganization).toMatch(/^[0-9a-f]{64}$/);
    expect(redis.call?.numberOfKeys).toBe(1);
    expect(redis.call?.args).toEqual([
      `aihub:content:rate:${hashedOrganization}`,
      '60000',
    ]);
    expect(redis.call?.script).toContain("redis.call('PTTL'");
    expect(redis.call?.script).toContain("redis.call('INCR'");
  });

  it('uses a per-Organization local window when Redis is unavailable', async () => {
    let now = 1_000;
    const limiter = new RedisContentRateLimiter('', () => now);

    for (let request = 0; request < 120; request += 1) {
      await expect(limiter.consume('org_content')).resolves.toEqual({
        allowed: true,
      });
    }
    await expect(limiter.consume('org_content')).resolves.toEqual({
      allowed: false,
      retryAfterMs: 60_000,
    });
    await expect(limiter.consume('org_other')).resolves.toEqual({
      allowed: true,
    });

    now += 60_001;
    await expect(limiter.consume('org_content')).resolves.toEqual({
      allowed: true,
    });
  });

  it('refuses new Organizations at local-map capacity until entries expire', async () => {
    let now = 1_000;
    const limiter = new RedisContentRateLimiter('', () => now);

    for (let organization = 0; organization < 10_000; organization += 1) {
      await limiter.consume(`org_${organization}`);
    }

    await expect(limiter.consume('org_over_limit')).rejects.toMatchObject({
      code: 'REDIS_UNAVAILABLE',
      retryable: true,
    });
    now += 60_001;
    await expect(limiter.consume('org_over_limit')).resolves.toEqual({
      allowed: true,
    });
  });

  it('returns to the shared Redis counter after a local fallback', async () => {
    const redis = new FakeRedis();
    const limiter = new RedisContentRateLimiter(
      'redis://test',
      () => 1_000,
      redis,
    );
    redis.fail = true;

    await expect(limiter.consume('org_content')).resolves.toEqual({
      allowed: true,
    });
    redis.fail = false;

    await expect(limiter.consume('org_content')).resolves.toEqual({
      allowed: true,
    });
    expect(redis.counts.size).toBe(1);
  });
});
