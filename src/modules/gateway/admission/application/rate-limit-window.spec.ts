import { stableOffsetMs } from '@/common/ids/stable-offset';
import {
  RATE_WINDOW_MS,
  rateLimitDecision,
  rateLimitStanding,
  rateLimitWindow,
} from './rate-limit-window';

const NOW = 1_782_000_000_000;

describe('rateLimitWindow', () => {
  it('keeps one fixed one-minute window per rate-limit scope', () => {
    const offset = stableOffsetMs('org_1', RATE_WINDOW_MS);
    expect(offset).toBeGreaterThan(0);
    expect(rateLimitWindow('org_1', offset)).toEqual({
      index: 0,
      resetInMs: RATE_WINDOW_MS,
    });

    const window = rateLimitWindow('org_1', NOW);
    const resetAt = NOW + window.resetInMs;

    expect(window.resetInMs).toBeGreaterThan(0);
    expect(window.resetInMs).toBeLessThanOrEqual(RATE_WINDOW_MS);
    expect(rateLimitWindow('org_1', resetAt - 1).index).toBe(window.index);
    expect(rateLimitWindow('org_1', resetAt)).toEqual({
      index: window.index + 1,
      resetInMs: RATE_WINDOW_MS,
    });
  });

  it('does not reset every Organization at the same instant', () => {
    const resets = new Set(
      Array.from({ length: 20 }, (_, organization) =>
        String(NOW + rateLimitWindow(`org_${organization}`, NOW).resetInMs),
      ),
    );

    expect(resets.size).toBeGreaterThan(10);
  });
});

describe('rateLimitStanding and rateLimitDecision', () => {
  const window = { resetInMs: 12_000 };

  it('computes remaining capacity clamped at zero', () => {
    expect(rateLimitStanding(5, 3, window)).toEqual({
      limit: 5,
      remaining: 2,
      resetInMs: 12_000,
    });
    expect(rateLimitStanding(5, 7, window)).toEqual({
      limit: 5,
      remaining: 0,
      resetInMs: 12_000,
    });
  });

  it('admits requests up to the limit and refuses above it with jittered retryAfterMs', () => {
    expect(rateLimitDecision(5, 5, window, () => 0.5)).toEqual({
      allowed: true,
      standing: { limit: 5, remaining: 0, resetInMs: 12_000 },
    });
    expect(rateLimitDecision(5, 6, window, () => 0)).toEqual({
      allowed: false,
      retryAfterMs: 12_000,
      standing: { limit: 5, remaining: 0, resetInMs: 12_000 },
    });
  });
});
