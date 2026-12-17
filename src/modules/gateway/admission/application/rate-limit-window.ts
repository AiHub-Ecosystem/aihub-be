import { jitteredRetryAfterMs } from '@/common/errors/retry-jitter';

import { stableOffsetMs } from '@/common/ids/stable-offset';
import type { RateLimitDecision, RateLimitStanding } from './rate-limiter.port';

export const RATE_WINDOW_MS = 60_000;

export interface RateLimitWindow {
  /** The fixed window's number for this rate-limit scope. */
  readonly index: number;
  /** Time until this scope's window resets, in `(0, RATE_WINDOW_MS]`. */
  readonly resetInMs: number;
}

/**
 * A rate-limit scope's fixed one-minute windows start at its own stable offset,
 * so Organizations do not all reset, and return, at the top of the minute.
 */
export function rateLimitWindow(scopeId: string, now: number): RateLimitWindow {
  const shifted = now - stableOffsetMs(scopeId, RATE_WINDOW_MS);
  const index = Math.floor(shifted / RATE_WINDOW_MS);
  return {
    index,
    resetInMs: (index + 1) * RATE_WINDOW_MS - shifted,
  };
}

/** What a rate-limit scope has left of its window after `count` requests. */
export function rateLimitStanding(
  limit: number,
  count: number,
  window: Pick<RateLimitWindow, 'resetInMs'>,
): RateLimitStanding {
  return {
    limit,
    remaining: Math.max(0, limit - count),
    resetInMs: window.resetInMs,
  };
}

/**
 * Admits the `count`-th request of a window up to `limit`. A refusal is told
 * to come back once the key's window resets, plus jitter.
 */
export function rateLimitDecision(
  limit: number,
  count: number,
  window: Pick<RateLimitWindow, 'resetInMs'>,
  random: () => number,
): RateLimitDecision {
  const standing = rateLimitStanding(limit, count, window);
  return count <= limit
    ? { allowed: true, standing }
    : {
        allowed: false,
        retryAfterMs: jitteredRetryAfterMs(window.resetInMs, random),
        standing,
      };
}
