import {
  AUTH_RATE_LIMIT_CHECK_SCRIPT,
  AUTH_RATE_LIMIT_WINDOW_SCRIPT,
  type AuthRedisClient,
  RedisAuthRateLimiter,
  hashRateLimitKey,
} from './redis-auth-rate-limiter';

class FakeRedis implements AuthRedisClient {
  call:
    | { script: string; numberOfKeys: number; args: readonly string[] }
    | undefined;

  async eval(
    script: string,
    numberOfKeys: number,
    ...args: string[]
  ): Promise<unknown> {
    this.call = { script, numberOfKeys, args };
    return [3, 2_500];
  }

  on(): void {}

  disconnect(): void {}
}

describe('RedisAuthRateLimiter', () => {
  it('hashes identity-bearing keys before using the protection store', () => {
    const callerAndEmail = JSON.stringify([
      '203.0.113.7',
      'person@example.com',
    ]);
    const hashed = hashRateLimitKey('auth_email_request', callerAndEmail);

    expect(hashed).toMatch(/^[0-9a-f]{64}$/);
    expect(hashed).not.toContain(callerAndEmail);
    expect(hashed).not.toContain('person@example.com');
  });

  it.each([
    ['organization_invitation_user', 'usr_owner'],
    ['organization_invitation_organization', 'org_acme'],
    ['organization_invitation_email', 'person@example.com'],
  ] as const)(
    '%s uses the distributed Redis window with the configured TTL',
    async (scope, key) => {
      const redis = new FakeRedis();
      const limiter = new RedisAuthRateLimiter(
        'redis://test',
        () => 1_000,
        redis,
      );

      await expect(
        limiter.consume({
          scope,
          key,
          limit: 2,
          windowMs: 60_000,
        }),
      ).resolves.toEqual({ allowed: false, retryAfterMs: 2_500 });
      expect(redis.call?.script).toBe(AUTH_RATE_LIMIT_WINDOW_SCRIPT);
      expect(redis.call?.script).toContain('ARGV[1]');
      expect(redis.call?.numberOfKeys).toBe(1);
      expect(redis.call?.args).toEqual([
        `aihub:auth:rate:${hashRateLimitKey(scope, key)}`,
        '60000',
      ]);
    },
  );

  it('uses the distributed Redis window with the configured TTL', async () => {
    const redis = new FakeRedis();
    const limiter = new RedisAuthRateLimiter(
      'redis://test',
      () => 1_000,
      redis,
    );

    await expect(
      limiter.consume({
        scope: 'auth_email_request',
        key: 'person@example.com',
        limit: 2,
        windowMs: 60_000,
      }),
    ).resolves.toEqual({ allowed: false, retryAfterMs: 2_500 });
    expect(redis.call?.script).toBe(AUTH_RATE_LIMIT_WINDOW_SCRIPT);
    expect(redis.call?.script).toContain('ARGV[1]');
    expect(redis.call?.numberOfKeys).toBe(1);
    expect(redis.call?.args).toEqual([
      `aihub:auth:rate:${hashRateLimitKey('auth_email_request', 'person@example.com')}`,
      '60000',
    ]);
  });

  it('checks the distributed counter and TTL without changing the window', async () => {
    const redis = new FakeRedis();
    const limiter = new RedisAuthRateLimiter(
      'redis://test',
      () => 1_000,
      redis,
    );

    await expect(
      limiter.check({
        scope: 'login_email',
        key: JSON.stringify(['203.0.113.7', 'person@example.com']),
        limit: 3,
        windowMs: 15 * 60_000,
      }),
    ).resolves.toEqual({ allowed: false, retryAfterMs: 2_500, count: 3 });
    expect(redis.call?.script).toBe(AUTH_RATE_LIMIT_CHECK_SCRIPT);
    expect(redis.call?.script).toContain("redis.call('GET'");
    expect(redis.call?.script).toContain("redis.call('PTTL'");
    expect(redis.call?.script).not.toContain("redis.call('INCR'");
    expect(redis.call?.script).not.toContain("redis.call('PEXPIRE'");
    expect(redis.call?.numberOfKeys).toBe(1);
    expect(redis.call?.args).toEqual([
      `aihub:auth:rate:${hashRateLimitKey(
        'login_email',
        JSON.stringify(['203.0.113.7', 'person@example.com']),
      )}`,
    ]);
  });

  it('checks the process fallback without spending a failure or extending its window', async () => {
    let now = 1_000;
    const limiter = new RedisAuthRateLimiter('', () => now);
    const input = {
      scope: 'login_ip' as const,
      key: '203.0.113.7',
      limit: 2,
      windowMs: 1_000,
    };

    await expect(limiter.consume(input)).resolves.toEqual({ allowed: true });
    await expect(limiter.check(input)).resolves.toEqual({
      allowed: true,
      count: 1,
    });
    await expect(limiter.check(input)).resolves.toEqual({
      allowed: true,
      count: 1,
    });
    await expect(limiter.consume(input)).resolves.toEqual({ allowed: true });
    await expect(limiter.check(input)).resolves.toEqual({
      allowed: false,
      retryAfterMs: 1_000,
      count: 2,
    });
    await expect(limiter.check(input)).resolves.toEqual({
      allowed: false,
      retryAfterMs: 1_000,
      count: 2,
    });

    now += 1_001;
    await expect(limiter.check(input)).resolves.toEqual({
      allowed: true,
      count: 0,
    });
  });

  it('keeps a bounded process-local fallback when Redis is unavailable', async () => {
    let now = 1_000;
    const limiter = new RedisAuthRateLimiter('', () => now);
    const input = {
      scope: 'auth_email_request' as const,
      key: JSON.stringify(['203.0.113.7', 'person@example.com']),
      limit: 2,
      windowMs: 1_000,
    };

    await expect(limiter.consume(input)).resolves.toEqual({ allowed: true });
    await expect(limiter.consume(input)).resolves.toEqual({ allowed: true });
    await expect(limiter.consume(input)).resolves.toMatchObject({
      allowed: false,
    });

    now += 1_001;
    await expect(limiter.consume(input)).resolves.toEqual({ allowed: true });
  });

  it('keeps an invitation scope available through fallback and resets its window', async () => {
    let now = 1_000;
    const limiter = new RedisAuthRateLimiter('', () => now);
    const input = {
      scope: 'organization_invitation_email' as const,
      key: 'person@example.com',
      limit: 1,
      windowMs: 1_000,
    };

    await expect(limiter.consume(input)).resolves.toEqual({ allowed: true });
    await expect(limiter.consume(input)).resolves.toMatchObject({
      allowed: false,
    });
    now += 1_001;
    await expect(limiter.consume(input)).resolves.toEqual({ allowed: true });
  });

  it.each([
    ['bearer_user', 120, 60_000],
    ['identity_config_user', 10, 15 * 60_000],
  ] as const)(
    'enforces the %s budget through fallback when Redis commands fail',
    async (scope, limit, windowMs) => {
      let now = 1_000;
      const redis = new FakeRedis();
      redis.eval = async () => {
        throw new Error('Redis unavailable');
      };
      const limiter = new RedisAuthRateLimiter(
        'redis://test',
        () => now,
        redis,
      );
      const input = { scope, key: 'user-account', limit, windowMs };

      for (let request = 0; request < limit; request += 1) {
        await expect(limiter.consume(input)).resolves.toEqual({
          allowed: true,
        });
      }
      await expect(limiter.consume(input)).resolves.toMatchObject({
        allowed: false,
        retryAfterMs: windowMs,
      });

      now += windowMs + 1;
      await expect(limiter.consume(input)).resolves.toEqual({ allowed: true });
    },
  );

  it('reclaims expired fallback keys before admitting a new one at the hard cap', async () => {
    let now = 1_000;
    const limiter = new RedisAuthRateLimiter('', () => now, undefined, 2);
    const consume = (key: string) =>
      limiter.consume({
        scope: 'verify_ip',
        key,
        limit: 1,
        windowMs: 1_000,
      });

    await expect(consume('first')).resolves.toEqual({ allowed: true });
    await expect(consume('second')).resolves.toEqual({ allowed: true });
    now += 1_001;
    await expect(consume('third')).resolves.toEqual({ allowed: true });
    await expect(consume('first')).resolves.toEqual({ allowed: true });
  });

  it('refuses a new key at the hard cap without resetting a live counter', async () => {
    let now = 1_000;
    const limiter = new RedisAuthRateLimiter('', () => now, undefined, 2);
    const consume = (key: string) =>
      limiter.consume({
        scope: 'verify_ip',
        key,
        limit: 1,
        windowMs: 60_000,
      });

    await expect(consume('first')).resolves.toEqual({ allowed: true });
    await expect(consume('second')).resolves.toEqual({ allowed: true });
    await expect(consume('first')).resolves.toMatchObject({
      allowed: false,
      retryAfterMs: 60_000,
    });
    await expect(consume('third')).resolves.toEqual({
      allowed: false,
      retryAfterMs: 60_000,
    });
    await expect(consume('first')).resolves.toMatchObject({
      allowed: false,
      retryAfterMs: 60_000,
    });

    now += 60_001;
    await expect(consume('first')).resolves.toEqual({ allowed: true });
  });
});
