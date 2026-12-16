import { ARGON2ID_DUMMY_HASH } from '@/modules/auth/local-credentials/application/argon2id-parameters';
import {
  EMAIL,
  localAuth,
  refusal,
  seedActiveAccount,
} from '@/modules/auth/testing/local-credentials.spec-support';
import { RedisAuthRateLimiter } from './redis-auth-rate-limiter';

const PASSWORD = 'correct horse battery';
const prefixAddress = (attempt: number) =>
  `2001:db8:1234:${attempt.toString(16)}::1`;

// These specs drive past the attempted-email delay threshold (ADR-0268), so
// the delay's timer callback runs immediately instead of being waited out.
// The delay itself stays the production code path; only elapsed time is elided.
function runDelaysImmediately(): () => void {
  const spy = jest.spyOn(globalThis, 'setTimeout').mockImplementation(((
    callback: () => void,
  ) => {
    callback();
    return 0;
  }) as unknown as typeof setTimeout);
  return () => {
    spy.mockRestore();
  };
}

describe('Argon2 aggregate admission', () => {
  it.each(['existing', 'unknown'] as const)(
    'stops login hashing across /64s at 100 failures for an %s email',
    async (account) => {
      const restoreDelays = runDelaysImmediately();
      try {
        let now = 1_000;
        const rateLimiter = new RedisAuthRateLimiter('', () => now);
        const context = localAuth({ rateLimiter });
        if (account === 'existing') seedActiveAccount(context.state);
        context.hasher.result = false;
        const verify = jest.spyOn(context.hasher, 'verify');
        const login = (ip: string) =>
          context.sessions.login({ email: EMAIL, password: PASSWORD }, ip);

        for (let attempt = 0; attempt < 100; attempt += 1) {
          await expect(login(prefixAddress(attempt))).rejects.toMatchObject({
            code: 'AUTH_CREDENTIALS_INVALID',
          });
        }
        expect(verify).toHaveBeenCalledTimes(100);
        expect(verify).toHaveBeenLastCalledWith(
          PASSWORD,
          account === 'unknown' ? ARGON2ID_DUMMY_HASH : `argon2:${PASSWORD}`,
        );

        now += 60_000;
        const blocked = await refusal(login(prefixAddress(100)));
        expect(blocked).toMatchObject({
          code: 'RATE_LIMITED',
          httpStatus: 429,
        });
        expect(blocked.retryAfterMs).toBeGreaterThanOrEqual(240_000 * 0.8);
        expect(blocked.retryAfterMs).toBeLessThanOrEqual(240_000 * 1.2);
        expect(verify).toHaveBeenCalledTimes(100);

        await expect(login('2001:db8:5678::1')).rejects.toMatchObject({
          code: 'AUTH_CREDENTIALS_INVALID',
        });
        expect(verify).toHaveBeenCalledTimes(101);
        now += 240_000;
        await expect(login(prefixAddress(100))).rejects.toMatchObject({
          code: 'AUTH_CREDENTIALS_INVALID',
        });
        expect(verify).toHaveBeenCalledTimes(102);
      } finally {
        restoreDelays();
      }
    },
  );

  it('stops registration hashing across /64s at 100 attempts', async () => {
    const rateLimiter = new RedisAuthRateLimiter('', () => 1_000);
    const { registration, hasher } = localAuth({ rateLimiter });
    const register = (attempt: number, ip: string) =>
      registration.register(
        {
          email: `person${attempt}@example.com`,
          username: `person_${attempt}`,
          password: PASSWORD,
        },
        ip,
      );

    for (let attempt = 0; attempt < 100; attempt += 1) {
      await expect(
        register(attempt, prefixAddress(attempt)),
      ).resolves.toMatchObject({
        status: 'pending_verification',
      });
    }
    await expect(register(100, prefixAddress(100))).rejects.toMatchObject({
      code: 'RATE_LIMITED',
    });
    expect(hasher.hashed).toHaveLength(100);
    await expect(register(101, '2001:db8:5678::1')).resolves.toMatchObject({
      status: 'pending_verification',
    });
    expect(hasher.hashed).toHaveLength(101);
  });

  it('shares the aggregate between registration and failed login', async () => {
    const restoreDelays = runDelaysImmediately();
    try {
      const rateLimiter = new RedisAuthRateLimiter('', () => 1_000);
      const { registration, sessions, hasher } = localAuth({ rateLimiter });
      for (let attempt = 0; attempt < 50; attempt += 1) {
        await registration.register(
          { email: EMAIL, username: 'person_01', password: PASSWORD },
          prefixAddress(attempt),
        );
        await expect(
          sessions.login(
            { email: 'unknown@example.com', password: PASSWORD },
            prefixAddress(attempt + 50),
          ),
        ).rejects.toMatchObject({ code: 'AUTH_CREDENTIALS_INVALID' });
      }
      await expect(
        registration.register(
          { email: EMAIL, username: 'person_01', password: PASSWORD },
          prefixAddress(100),
        ),
      ).rejects.toMatchObject({ code: 'RATE_LIMITED' });
      await expect(
        sessions.login(
          { email: EMAIL, password: PASSWORD },
          prefixAddress(101),
        ),
      ).rejects.toMatchObject({ code: 'RATE_LIMITED' });
      expect(hasher.hashed).toHaveLength(50);
      expect(hasher.verified).toHaveLength(50);
    } finally {
      restoreDelays();
    }
  });

  it('does not spend the aggregate on registrations refused by existing budgets', async () => {
    const rateLimiter = new RedisAuthRateLimiter('', () => 1_000);
    const { registration, sessions, hasher } = localAuth({ rateLimiter });
    const register = (attempt: number, ip: string) =>
      registration.register(
        {
          email: `person${attempt}@example.com`,
          username: `person_${attempt}`,
          password: PASSWORD,
        },
        ip,
      );

    for (let attempt = 0; attempt < 5; attempt += 1) {
      await register(attempt, prefixAddress(0));
    }
    for (let attempt = 5; attempt < 155; attempt += 1) {
      await expect(register(attempt, prefixAddress(0))).rejects.toMatchObject({
        code: 'RATE_LIMITED',
      });
    }
    expect(hasher.hashed).toHaveLength(5);

    await expect(register(155, prefixAddress(1))).resolves.toMatchObject({
      status: 'pending_verification',
    });
    expect(hasher.hashed).toHaveLength(6);
    await expect(
      sessions.login(
        { email: 'unknown@example.com', password: PASSWORD },
        prefixAddress(1),
      ),
    ).rejects.toMatchObject({ code: 'AUTH_CREDENTIALS_INVALID' });
    expect(hasher.verified).toHaveLength(1);
  });

  it('shares an IPv4 /24 with mapped callers while leaving another /24 available', async () => {
    const restoreDelays = runDelaysImmediately();
    try {
      const rateLimiter = new RedisAuthRateLimiter('', () => 1_000);
      const { sessions, hasher } = localAuth({ rateLimiter });
      const login = (ip: string) =>
        sessions.login({ email: EMAIL, password: PASSWORD }, ip);
      for (let attempt = 1; attempt <= 100; attempt += 1) {
        await expect(login(`192.0.2.${attempt}`)).rejects.toMatchObject({
          code: 'AUTH_CREDENTIALS_INVALID',
        });
      }
      await expect(login('::ffff:192.0.2.101')).rejects.toMatchObject({
        code: 'RATE_LIMITED',
      });
      expect(hasher.verified).toHaveLength(100);
      await expect(login('192.0.3.1')).rejects.toMatchObject({
        code: 'AUTH_CREDENTIALS_INVALID',
      });
      expect(hasher.verified).toHaveLength(101);
    } finally {
      restoreDelays();
    }
  });

  it('does not spend the aggregate on successful login', async () => {
    const rateLimiter = new RedisAuthRateLimiter('', () => 1_000);
    const context = localAuth({ rateLimiter });
    seedActiveAccount(context.state);
    for (let attempt = 0; attempt < 101; attempt += 1) {
      await expect(
        context.sessions.login(
          { email: EMAIL, password: PASSWORD },
          prefixAddress(attempt),
        ),
      ).resolves.toMatchObject({ kind: 'session' });
    }
    expect(context.hasher.verified).toHaveLength(101);
  });
});
