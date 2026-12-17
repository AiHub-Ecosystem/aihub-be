import { createHash } from 'node:crypto';

import { recordRedisUnavailable } from '@/common/observability/metrics/redis-unavailable-metric';
import {
  REDIS_NO_REPLAY_OPTIONS,
  createRedisClient,
} from '@/common/redis/create-redis-client';
import type {
  AuthRateLimitScope,
  AuthRateLimiterPort,
} from '@/modules/auth/rate-limit/application/auth-rate-limiter.port';

import { recordAuthRateLimitFallbackFull } from './auth-rate-limit-fallback-full-metric';

// docs/operations/redis-round-trip.md: at least three times the measured p95
// round trip to Redis, rounded up to 100 ms.
const REDIS_COMMAND_TIMEOUT_MS = 400;

const WINDOW_SCRIPT = `
local current = redis.call('INCR', KEYS[1])
if current == 1 then
  redis.call('PEXPIRE', KEYS[1], ARGV[1])
end
return { current, redis.call('PTTL', KEYS[1]) }
`;

const CHECK_SCRIPT = `
local current = tonumber(redis.call('GET', KEYS[1]) or '0')
return { current, redis.call('PTTL', KEYS[1]) }
`;

export const AUTH_RATE_LIMIT_WINDOW_SCRIPT = WINDOW_SCRIPT;
export const AUTH_RATE_LIMIT_CHECK_SCRIPT = CHECK_SCRIPT;

export function hashRateLimitKey(
  scope: AuthRateLimitScope,
  key: string,
): string {
  return createHash('sha256').update(`${scope}:${key}`, 'utf8').digest('hex');
}

interface CounterState {
  count: number;
  resetAt: number;
}

export interface AuthRedisClient {
  eval(
    script: string,
    numberOfKeys: number,
    ...args: string[]
  ): Promise<unknown>;
  on(event: string, listener: (...args: unknown[]) => void): unknown;
  disconnect(): void;
}

const MAX_FALLBACK_KEYS = 10_000;

export class RedisAuthRateLimiter implements AuthRateLimiterPort {
  private readonly redis: AuthRedisClient | undefined;
  private readonly fallback = new Map<string, CounterState>();
  private readonly now: () => number;
  private readonly maxFallbackKeys: number;

  constructor(
    redisUrl: string,
    now: () => number = Date.now,
    redisClient?: AuthRedisClient,
    maxFallbackKeys = MAX_FALLBACK_KEYS,
  ) {
    this.now = now;
    this.maxFallbackKeys = maxFallbackKeys;
    if (redisClient !== undefined) {
      redisClient.on('error', () => undefined);
      this.redis = redisClient;
      return;
    }
    if (redisUrl.trim().length === 0) {
      return;
    }
    this.redis = createRedisClient(redisUrl, {
      commandTimeoutMs: REDIS_COMMAND_TIMEOUT_MS,
      lazyConnect: true,
      ...REDIS_NO_REPLAY_OPTIONS,
    });
  }

  async consume(
    input: Parameters<AuthRateLimiterPort['consume']>[0],
  ): ReturnType<AuthRateLimiterPort['consume']> {
    const hashed = hashRateLimitKey(input.scope, input.key);
    if (this.redis !== undefined) {
      try {
        const result: unknown = await this.redis.eval(
          AUTH_RATE_LIMIT_WINDOW_SCRIPT,
          1,
          `aihub:auth:rate:${hashed}`,
          String(input.windowMs),
        );
        const resultValues: unknown[] = Array.isArray(result) ? result : [];
        const [count, ttl] = resultValues;
        if (typeof count === 'number' && typeof ttl === 'number') {
          return {
            allowed: count <= input.limit,
            ...(count <= input.limit ? {} : { retryAfterMs: Math.max(0, ttl) }),
          };
        }
      } catch {
        // Redis is protection state; a bounded local fallback keeps auth
        // available while the shared counter recovers.
        recordRedisUnavailable('auth_rate_limit');
      }
    }
    return this.consumeFallback(hashed, input.limit, input.windowMs);
  }

  async check(
    input: Parameters<AuthRateLimiterPort['check']>[0],
  ): ReturnType<AuthRateLimiterPort['check']> {
    const hashed = hashRateLimitKey(input.scope, input.key);
    if (this.redis !== undefined) {
      try {
        const result: unknown = await this.redis.eval(
          AUTH_RATE_LIMIT_CHECK_SCRIPT,
          1,
          `aihub:auth:rate:${hashed}`,
        );
        const resultValues: unknown[] = Array.isArray(result) ? result : [];
        const [count, ttl] = resultValues;
        if (typeof count === 'number' && typeof ttl === 'number') {
          return count < input.limit
            ? { allowed: true, count }
            : { allowed: false, retryAfterMs: Math.max(0, ttl), count };
        }
      } catch {
        // Redis is protection state; a bounded local fallback keeps auth
        // available while the shared counter recovers.
        recordRedisUnavailable('auth_rate_limit');
      }
    }
    return this.checkFallback(hashed, input.limit);
  }

  async onModuleDestroy(): Promise<void> {
    this.redis?.disconnect();
  }

  private consumeFallback(
    hashed: string,
    limit: number,
    windowMs: number,
  ): { readonly allowed: boolean; readonly retryAfterMs?: number } {
    const now = this.now();
    let existing = this.fallback.get(hashed);
    if (existing !== undefined && existing.resetAt <= now) {
      this.fallback.delete(hashed);
      existing = undefined;
    }
    if (existing === undefined && this.fallback.size >= this.maxFallbackKeys) {
      // Expired counters free a slot; a live counter is never reset by traffic
      // on another key (#860).
      for (const [key, stored] of this.fallback) {
        if (stored.resetAt <= now) this.fallback.delete(key);
      }
      if (this.fallback.size >= this.maxFallbackKeys) {
        recordAuthRateLimitFallbackFull();
        return { allowed: false, retryAfterMs: Math.max(0, windowMs) };
      }
    }
    const state = existing ?? { count: 0, resetAt: now + windowMs };
    state.count += 1;
    this.fallback.set(hashed, state);
    return state.count <= limit
      ? { allowed: true }
      : { allowed: false, retryAfterMs: Math.max(0, state.resetAt - now) };
  }

  private checkFallback(
    hashed: string,
    limit: number,
  ): {
    readonly allowed: boolean;
    readonly retryAfterMs?: number;
    readonly count?: number;
  } {
    const now = this.now();
    const state = this.fallback.get(hashed);
    const count = state === undefined || state.resetAt <= now ? 0 : state.count;
    if (count < limit) {
      return { allowed: true, count };
    }
    return {
      allowed: false,
      retryAfterMs: Math.max(0, (state?.resetAt ?? now) - now),
      count,
    };
  }
}
