import { AppError } from '@/common/errors/app-error';
import { registry } from '@/common/observability/metrics/metrics';
import {
  applyAuthRateLimitDelay,
  checkAuthRateLimits,
  enforceAuthRateLimits,
} from './auth-rate-limit';
import type { AuthRateLimiterPort } from './auth-rate-limiter.port';

type Limit = Parameters<AuthRateLimiterPort['consume']>[0];
type Decision = Awaited<ReturnType<AuthRateLimiterPort['consume']>>;

const IP_LIMIT: Limit = {
  scope: 'login_ip',
  key: '198.51.100.7',
  limit: 20,
  windowMs: 5 * 60_000,
};
const EMAIL_LIMIT: Limit = {
  scope: 'login_email',
  key: '["198.51.100.7","person@example.com"]',
  limit: 5,
  windowMs: 15 * 60_000,
};
const PREFIX_LIMIT: Limit = {
  scope: 'auth_argon2_prefix',
  key: '2001:db8:1234::',
  limit: 100,
  windowMs: 5 * 60_000,
};
const ACCOUNT_LIMIT: Limit = {
  scope: 'login_account',
  key: 'person@example.com',
  limit: 20,
  windowMs: 60 * 60_000,
};
const DELAY_POLICY = { stepMs: 1_000, maxMs: 30_000 };

class FakeLimiter implements AuthRateLimiterPort {
  readonly checked: string[] = [];
  readonly consumed: string[] = [];
  decisions = new Map<Limit['scope'], Decision>();

  async check(input: Limit): Promise<Decision> {
    this.checked.push(input.scope);
    return this.decisions.get(input.scope) ?? { allowed: true };
  }

  async consume(input: Limit): Promise<Decision> {
    this.consumed.push(input.scope);
    return this.decisions.get(input.scope) ?? { allowed: true };
  }
}

async function refusalOf(
  run: (limiter: AuthRateLimiterPort) => Promise<void>,
  decisions: Map<Limit['scope'], Decision>,
): Promise<AppError> {
  const limiter = new FakeLimiter();
  limiter.decisions = decisions;
  try {
    await run(limiter);
  } catch (error) {
    return error as AppError;
  }
  throw new Error('expected a rate-limited refusal');
}

/**
 * ADR-0096 promises one refusal for every authentication budget: `429
 * RATE_LIMITED`, retryable, a retry hint in the body and `Retry-After` on the
 * response. These tests exist so a route that builds its own refusal again, or
 * forgets the header flag, fails here rather than at an integrator.
 */
describe('authentication rate-limit refusals', () => {
  describe('Argon2 aggregate retry hints', () => {
    afterEach(() => jest.restoreAllMocks());

    it.each([0, 0.5, 1])(
      'jitters the remaining window by ±20%% with random %s',
      async (random) => {
        jest.spyOn(Math, 'random').mockReturnValue(random);
        const refusal = await refusalOf(
          (limiter) => checkAuthRateLimits(limiter, [IP_LIMIT, PREFIX_LIMIT]),
          new Map([
            ['auth_argon2_prefix', { allowed: false, retryAfterMs: 240_000 }],
          ]),
        );
        expect(refusal).toMatchObject({
          code: 'RATE_LIMITED',
          httpStatus: 429,
        });
        expect(refusal.retryAfterMs).toBe(
          Math.round(240_000 * (0.8 + random * 0.4)),
        );
      },
    );

    it('keeps the aggregate retry hint at least one second', async () => {
      jest.spyOn(Math, 'random').mockReturnValue(0);
      const refusal = await refusalOf(
        (limiter) => enforceAuthRateLimits(limiter, [PREFIX_LIMIT]),
        new Map([
          ['auth_argon2_prefix', { allowed: false, retryAfterMs: 200 }],
        ]),
      );
      expect(refusal.retryAfterMs).toBe(1_000);
    });

    it('preserves the longest exact wait when another dimension also refuses', async () => {
      jest.spyOn(Math, 'random').mockReturnValue(0);
      const refusal = await refusalOf(
        (limiter) => checkAuthRateLimits(limiter, [IP_LIMIT, PREFIX_LIMIT]),
        new Map([
          ['auth_argon2_prefix', { allowed: false, retryAfterMs: 240_000 }],
          ['login_ip', { allowed: false, retryAfterMs: 60_000 }],
        ]),
      );
      expect(refusal.retryAfterMs).toBe(240_000);
    });
  });

  describe('the refusal itself', () => {
    it('answers with the public code, message and retryable flag', async () => {
      const refusal = await refusalOf(
        (limiter) => enforceAuthRateLimits(limiter, [IP_LIMIT]),
        new Map([['login_ip', { allowed: false, retryAfterMs: 60_000 }]]),
      );

      expect(refusal).toBeInstanceOf(AppError);
      expect(refusal.code).toBe('RATE_LIMITED');
      expect(refusal.httpStatus).toBe(429);
      expect(refusal.message).toBe('Too many requests');
      expect(refusal.retryable).toBe(true);
    });

    it('carries the wait, which the filter also sends as Retry-After', async () => {
      const refusal = await refusalOf(
        (limiter) => checkAuthRateLimits(limiter, [EMAIL_LIMIT]),
        new Map([['login_email', { allowed: false, retryAfterMs: 900_000 }]]),
      );

      expect(refusal.retryAfterMs).toBe(900_000);
    });

    // A refusal with no wait to report is still rate limited; with no number to
    // send, the filter sends no header either.
    it('carries no wait when no window reports one', async () => {
      const refusal = await refusalOf(
        (limiter) => enforceAuthRateLimits(limiter, [IP_LIMIT]),
        new Map([['login_ip', { allowed: false }]]),
      );

      expect(refusal.retryAfterMs).toBeUndefined();
    });
  });

  describe('several dimensions refusing the same request', () => {
    it('reports the longest wait standing, so a retry that obeys it can succeed', async () => {
      const refusal = await refusalOf(
        (limiter) => enforceAuthRateLimits(limiter, [IP_LIMIT, EMAIL_LIMIT]),
        new Map([
          ['login_ip', { allowed: false, retryAfterMs: 60_000 }],
          ['login_email', { allowed: false, retryAfterMs: 15 * 60_000 }],
        ]),
      );

      expect(refusal.retryAfterMs).toBe(15 * 60_000);
    });

    it('reports the same wait whichever dimension is checked first', async () => {
      const decisions = new Map<Limit['scope'], Decision>([
        ['login_ip', { allowed: false, retryAfterMs: 60_000 }],
        ['login_email', { allowed: false, retryAfterMs: 15 * 60_000 }],
      ]);

      const ipFirst = await refusalOf(
        (limiter) => enforceAuthRateLimits(limiter, [IP_LIMIT, EMAIL_LIMIT]),
        decisions,
      );
      const emailFirst = await refusalOf(
        (limiter) => enforceAuthRateLimits(limiter, [EMAIL_LIMIT, IP_LIMIT]),
        decisions,
      );

      expect(emailFirst.retryAfterMs).toBe(ipFirst.retryAfterMs);
    });

    it('reports the refused dimension when the other still admits', async () => {
      const refusal = await refusalOf(
        (limiter) => enforceAuthRateLimits(limiter, [IP_LIMIT, EMAIL_LIMIT]),
        new Map([['login_ip', { allowed: false, retryAfterMs: 60_000 }]]),
      );

      expect(refusal.retryAfterMs).toBe(60_000);
    });

    it('skips a refused dimension that knows no wait rather than reading it as zero', async () => {
      const refusal = await refusalOf(
        (limiter) => enforceAuthRateLimits(limiter, [IP_LIMIT, EMAIL_LIMIT]),
        new Map([
          ['login_ip', { allowed: false }],
          ['login_email', { allowed: false, retryAfterMs: 15 * 60_000 }],
        ]),
      );

      expect(refusal.retryAfterMs).toBe(15 * 60_000);
    });
  });

  describe('concurrent evaluation', () => {
    it('starts every dimension before waiting on any of them', async () => {
      const started: string[] = [];
      let release!: () => void;
      const bothStarted = new Promise<void>((resolve) => {
        release = resolve;
      });
      const limiter: AuthRateLimiterPort = {
        async check(input) {
          started.push(input.scope);
          if (started.length === 2) release();
          await bothStarted;
          return { allowed: true };
        },
        async consume(input) {
          started.push(input.scope);
          if (started.length === 2) release();
          await bothStarted;
          return { allowed: true };
        },
      };

      const pending = enforceAuthRateLimits(limiter, [IP_LIMIT, EMAIL_LIMIT]);
      const startedBeforeAnySettled = [...started];
      // Release any still-pending first dimension so a sequential limiter
      // resolves cleanly and fails on the assertion instead of hanging.
      release();
      await pending;

      expect(startedBeforeAnySettled).toEqual(['login_ip', 'login_email']);
    });
  });

  describe('the two verbs', () => {
    it('checks every dimension before refusing and consumes none of them', async () => {
      const limiter = new FakeLimiter();
      limiter.decisions = new Map([
        ['login_ip', { allowed: false, retryAfterMs: 60_000 }],
      ]);

      await expect(
        checkAuthRateLimits(limiter, [IP_LIMIT, EMAIL_LIMIT]),
      ).rejects.toMatchObject({ code: 'RATE_LIMITED' });

      expect(limiter.checked).toEqual(['login_ip', 'login_email']);
      expect(limiter.consumed).toEqual([]);
    });

    // The second dimension's budget is spent even when the first already
    // refuses. Not spending it would leave a second attempt with a full budget
    // on the very dimension the caller was just told to wait out.
    it('consumes every dimension before refusing', async () => {
      const limiter = new FakeLimiter();
      limiter.decisions = new Map([
        ['login_ip', { allowed: false, retryAfterMs: 60_000 }],
      ]);

      await expect(
        enforceAuthRateLimits(limiter, [IP_LIMIT, EMAIL_LIMIT]),
      ).rejects.toMatchObject({ code: 'RATE_LIMITED' });

      expect(limiter.consumed).toEqual(['login_ip', 'login_email']);
    });

    it('consumes every dimension when they all admit', async () => {
      const limiter = new FakeLimiter();

      await enforceAuthRateLimits(limiter, [IP_LIMIT, EMAIL_LIMIT]);

      expect(limiter.consumed).toEqual(['login_ip', 'login_email']);
    });

    it('accepts an empty dimension list', async () => {
      const limiter = new FakeLimiter();

      await expect(checkAuthRateLimits(limiter, [])).resolves.toBeUndefined();
      await expect(enforceAuthRateLimits(limiter, [])).resolves.toBeUndefined();
      expect(limiter.consumed).toEqual([]);
    });
  });

  // ADR-0268: the attempted-email budget delays instead of refusing, so a
  // correct proof is never turned away by this dimension.
  describe('attempted-email login delay', () => {
    afterEach(() => {
      jest.useRealTimers();
      jest.restoreAllMocks();
    });

    async function delayedAttemptsTotal(): Promise<number> {
      const metric = registry.getSingleMetric(
        'aihub_auth_login_delayed_attempts_total',
      );
      if (metric === undefined) {
        return 0;
      }
      const result: unknown = await metric.get();
      const samples = Array.isArray(result)
        ? result
        : ((result as { values?: unknown[] }).values ?? [result]);
      return (samples[0] as { value?: number } | undefined)?.value ?? 0;
    }

    it('does not delay below the failure threshold', async () => {
      const limiter = new FakeLimiter();
      limiter.decisions = new Map([
        ['login_account', { allowed: true, count: 19 }],
      ]);

      await expect(
        applyAuthRateLimitDelay(limiter, ACCOUNT_LIMIT, DELAY_POLICY),
      ).resolves.toBeUndefined();
      expect(limiter.checked).toEqual(['login_account']);
    });

    it('delays one step per failure beyond the threshold', async () => {
      jest.useFakeTimers();
      jest.spyOn(Math, 'random').mockReturnValue(0.5);
      const limiter = new FakeLimiter();
      limiter.decisions = new Map([
        ['login_account', { allowed: false, count: 25 }],
      ]);
      const before = await delayedAttemptsTotal();

      let settled = false;
      const pending = applyAuthRateLimitDelay(
        limiter,
        ACCOUNT_LIMIT,
        DELAY_POLICY,
      ).then(() => {
        settled = true;
        return true;
      });

      await jest.advanceTimersByTimeAsync(5_999);
      expect(settled).toBe(false);
      await jest.advanceTimersByTimeAsync(1);
      await pending;
      expect(settled).toBe(true);
      expect(await delayedAttemptsTotal()).toBe(before + 1);
    });

    it('clamps the delay at the policy maximum', async () => {
      jest.useFakeTimers();
      jest.spyOn(Math, 'random').mockReturnValue(0.5);
      const limiter = new FakeLimiter();
      limiter.decisions = new Map([
        ['login_account', { allowed: false, count: 1_000 }],
      ]);

      let settled = false;
      const pending = applyAuthRateLimitDelay(
        limiter,
        ACCOUNT_LIMIT,
        DELAY_POLICY,
      ).then(() => {
        settled = true;
        return true;
      });

      await jest.advanceTimersByTimeAsync(29_999);
      expect(settled).toBe(false);
      await jest.advanceTimersByTimeAsync(1);
      await pending;
      expect(settled).toBe(true);
    });
  });
});
