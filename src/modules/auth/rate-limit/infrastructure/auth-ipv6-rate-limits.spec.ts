import { registry } from '@/common/observability/metrics/metrics';
import {
  authenticateCredentials,
  checkLoginLimits,
  rejectCredentials,
} from '@/modules/auth/local-credentials/public/credential-check';
import {
  EMAIL,
  localAuth,
  seedActiveAccount,
} from '@/modules/auth/testing/local-credentials.spec-support';
import {
  AUTH_RATE_LIMIT_WINDOW_SCRIPT,
  type AuthRedisClient,
  RedisAuthRateLimiter,
} from './redis-auth-rate-limiter';

class WindowRedis implements AuthRedisClient {
  private readonly counters = new Map<
    string,
    { count: number; resetAt: number }
  >();
  unavailable = false;

  constructor(private readonly now: () => number) {}

  async eval(
    script: string,
    _numberOfKeys: number,
    ...args: string[]
  ): Promise<unknown> {
    if (this.unavailable) throw new Error('Redis unavailable');
    const key = args[0] ?? '';
    const existing = this.counters.get(key);
    const state =
      existing !== undefined && existing.resetAt > this.now()
        ? existing
        : { count: 0, resetAt: this.now() + Number(args[1]) };
    if (script === AUTH_RATE_LIMIT_WINDOW_SCRIPT) {
      state.count += 1;
      this.counters.set(key, state);
    }
    return [state.count, state.count === 0 ? -2 : state.resetAt - this.now()];
  }

  on(): void {}
  disconnect(): void {}
}

async function unavailableCount(): Promise<number> {
  const line = (await registry.metrics())
    .split('\n')
    .find((sample) =>
      sample.startsWith(
        'aihub_redis_unavailable_total{seam="auth_rate_limit"} ',
      ),
    );
  return Number(line?.split(' ').at(-1) ?? 0);
}

describe('IPv6 authentication caller budgets', () => {
  it('shares the caller-and-email login budget within one /64 only', async () => {
    const limiter = new RedisAuthRateLimiter('', () => 1_000);
    for (let attempt = 1; attempt <= 5; attempt += 1) {
      await expect(
        rejectCredentials(
          limiter,
          `2001:db8:1234:5678::${attempt}`,
          'person@example.com',
        ),
      ).rejects.toMatchObject({ code: 'AUTH_CREDENTIALS_INVALID' });
    }

    await expect(
      checkLoginLimits(
        limiter,
        '2001:db8:1234:5678::abcd',
        'person@example.com',
      ),
    ).rejects.toMatchObject({ code: 'RATE_LIMITED', retryAfterMs: 900_000 });
    await expect(
      checkLoginLimits(limiter, '2001:db8:1234:5679::1', 'person@example.com'),
    ).resolves.toBeUndefined();
    await expect(
      checkLoginLimits(
        limiter,
        '2001:db8:1234:5678::abcd',
        'other@example.com',
      ),
    ).resolves.toBeUndefined();
  });

  it('shares the login IP budget across different emails in a /64', async () => {
    const limiter = new RedisAuthRateLimiter('', () => 1_000);
    for (let attempt = 1; attempt <= 20; attempt += 1) {
      await expect(
        rejectCredentials(
          limiter,
          `2001:db8:1234:5678::${attempt}`,
          `person${attempt}@example.com`,
        ),
      ).rejects.toMatchObject({ code: 'AUTH_CREDENTIALS_INVALID' });
    }
    await expect(
      checkLoginLimits(limiter, '2001:db8:1234:5678::abcd', 'new@example.com'),
    ).rejects.toMatchObject({ code: 'RATE_LIMITED', retryAfterMs: 300_000 });
    await expect(
      checkLoginLimits(limiter, '2001:db8:1234:5679::abcd', 'new@example.com'),
    ).resolves.toBeUndefined();
  });

  it.each(['Redis', 'fallback'] as const)(
    'uses the same group for check and failure consumption in %s without extending the window',
    async (store) => {
      let now = 1_000;
      const redis = new WindowRedis(() => now);
      redis.unavailable = store === 'fallback';
      const limiter = new RedisAuthRateLimiter(
        'redis://test',
        () => now,
        redis,
      );
      const before = await unavailableCount();
      const check = () =>
        checkLoginLimits(
          limiter,
          '2001:db8:1234:5678::abcd',
          'person@example.com',
        );

      for (let attempt = 1; attempt <= 5; attempt += 1) {
        await expect(check()).resolves.toBeUndefined();
        await expect(
          rejectCredentials(
            limiter,
            `2001:db8:1234:5678::${attempt}`,
            'person@example.com',
          ),
        ).rejects.toMatchObject({ code: 'AUTH_CREDENTIALS_INVALID' });
      }
      now += 1_000;
      await expect(check()).rejects.toMatchObject({
        code: 'RATE_LIMITED',
        retryAfterMs: 899_000,
      });
      await expect(check()).rejects.toMatchObject({
        code: 'RATE_LIMITED',
        retryAfterMs: 899_000,
      });
      now += 899_000;
      await expect(check()).resolves.toBeUndefined();
      expect((await unavailableCount()) > before).toBe(store === 'fallback');
    },
  );

  it('does not spend or reset the shared failed-proof budget on successful login', async () => {
    const context = localAuth();
    seedActiveAccount(context.state);
    const limiter = new RedisAuthRateLimiter('', () => 1_000);
    const ip = '2001:db8:1234:5678::1';
    for (let attempt = 0; attempt < 4; attempt += 1) {
      await expect(rejectCredentials(limiter, ip, EMAIL)).rejects.toMatchObject(
        {
          code: 'AUTH_CREDENTIALS_INVALID',
        },
      );
    }
    for (let attempt = 0; attempt < 6; attempt += 1) {
      await expect(
        authenticateCredentials(
          {
            userAccounts: context.userAccounts,
            passwordHasher: context.hasher,
            rateLimiter: limiter,
          },
          { email: ' Person@Example.com ', password: 'correct horse battery' },
          '2001:db8:1234:5678::2',
        ),
      ).resolves.toMatchObject({ email: EMAIL });
    }
    await expect(rejectCredentials(limiter, ip, EMAIL)).rejects.toMatchObject({
      code: 'AUTH_CREDENTIALS_INVALID',
    });
    await expect(checkLoginLimits(limiter, ip, EMAIL)).rejects.toMatchObject({
      code: 'RATE_LIMITED',
      retryAfterMs: 900_000,
    });
  });

  it.each(['::ffff:192.0.2.1', '::ffff:c000:201'])(
    'shares the IPv4 login budget with mapped address %s',
    async (mapped) => {
      const limiter = new RedisAuthRateLimiter('', () => 1_000);
      for (let attempt = 0; attempt < 5; attempt += 1) {
        await expect(
          rejectCredentials(limiter, '192.0.2.1', EMAIL),
        ).rejects.toMatchObject({
          code: 'AUTH_CREDENTIALS_INVALID',
        });
      }
      await expect(
        checkLoginLimits(limiter, mapped, EMAIL),
      ).rejects.toMatchObject({
        code: 'RATE_LIMITED',
        retryAfterMs: 900_000,
      });
      await expect(
        checkLoginLimits(limiter, '192.0.2.2', EMAIL),
      ).resolves.toBeUndefined();
    },
  );
});
