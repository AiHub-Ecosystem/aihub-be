import { Logger } from '@nestjs/common';

import { AppError, internalError } from '@/common/errors/app-error';
import { outageRetryAfterMs } from '@/common/errors/retry-jitter';
import { stableOffsetMs } from '@/common/ids/stable-offset';
import { RedisHealthReporter } from '@/common/redis/redis-health-reporter';
import {
  RATE_WINDOW_MS,
  rateLimitDecision,
} from '@/modules/gateway/admission/application/rate-limit-window';
import type {
  RateLimitDecision,
  RateLimitRequest,
  RateLimiterPort,
} from '@/modules/gateway/admission/application/rate-limiter.port';
import {
  type RedisGatewayClient,
  createRedisGatewayClient,
} from '@/modules/gateway/shared/infrastructure/redis-gateway.client';

export type RedisRateLimitClient = Pick<RedisGatewayClient, 'evalNumbers'>;

export class RedisRateLimiter implements RateLimiterPort {
  private readonly client: RedisRateLimitClient | undefined;
  private readonly ownedClient: RedisGatewayClient | undefined;
  private readonly random: () => number;
  private readonly health: RedisHealthReporter;

  constructor(
    url: string,
    client?: RedisRateLimitClient,
    logger: Pick<Logger, 'warn' | 'log'> = new Logger(RedisRateLimiter.name),
    random: () => number = Math.random,
  ) {
    this.ownedClient =
      client === undefined ? createRedisGatewayClient(url) : undefined;
    this.client = client ?? this.ownedClient;
    this.random = random;
    this.health = new RedisHealthReporter(
      'rate_limit',
      'rate limiter',
      logger,
      'refusing requests until it recovers',
    );
  }

  async consume(request: RateLimitRequest): Promise<RateLimitDecision> {
    const client = this.client;
    if (client === undefined) {
      this.health.reportDegraded();
      throw this.unavailableError();
    }

    try {
      const reply = await client.evalNumbers(
        `${REDIS_RATE_WINDOW}\nreturn {consume_rate(KEYS[1], tonumber(ARGV[1]))}`,
        1,
        rateLimitKey(request.keyId),
        stableOffsetMs(request.keyId, RATE_WINDOW_MS),
      );
      const { count, resetInMs } = verifiedRateReply(reply);
      this.health.reportRecovered();
      return rateLimitDecision(
        request.limit,
        count,
        { resetInMs },
        this.random,
      );
    } catch (error) {
      this.health.reportDegraded(error);
      throw this.unavailableError(error);
    }
  }

  async onModuleDestroy(): Promise<void> {
    await this.ownedClient?.quit().catch(() => undefined);
  }

  private unavailableError(cause?: unknown): AppError {
    return new AppError({
      code: 'REDIS_UNAVAILABLE',
      message: 'Rate-limit controls are temporarily unavailable',
      retryable: true,
      retryAfterMs: outageRetryAfterMs(this.random),
      diagnostic: 'rate-limit-redis-unavailable',
      ...(cause === undefined ? {} : { cause }),
    });
  }
}

/** Shared by ordinary and graded admission; all Redis keys come from KEYS. */
export const REDIS_RATE_WINDOW = `
local function consume_rate(key, offset)
  local clock = redis.call('TIME')
  local now = tonumber(clock[1]) * 1000 + math.floor(tonumber(clock[2]) / 1000)
  local window = math.floor((now - offset) / ${RATE_WINDOW_MS})
  local reset = (window + 1) * ${RATE_WINDOW_MS} + offset - now
  local kind = redis.call('TYPE', key).ok
  local count = 0
  if kind ~= 'none' then
    if kind ~= 'hash' then error('Invalid rate state type') end
    local state = redis.call('HMGET', key, 'window', 'count')
    local previous = tonumber(state[1])
    local consumed = tonumber(state[2])
    if not previous or previous < 0 or previous ~= math.floor(previous)
      or previous > window or not consumed or consumed < 1
      or consumed ~= math.floor(consumed) or consumed >= 9007199254740991
      or redis.call('PTTL', key) < 0 then
      error('Invalid retained rate state')
    end
    if previous == window then count = consumed end
  end
  count = count + 1
  redis.call('HSET', key, 'window', window, 'count', count)
  redis.call('EXPIRE', key, 120)
  return count, reset
end
`;

export function rateLimitKey(keyId: string): string {
  return `aihub:v2:rl:${keyId}`;
}

export function verifiedRateReply(reply: readonly number[]): {
  count: number;
  resetInMs: number;
} {
  const [count, resetInMs] = reply;
  if (
    reply.length !== 2 ||
    count === undefined ||
    resetInMs === undefined ||
    !Number.isSafeInteger(count) ||
    count < 1 ||
    !Number.isSafeInteger(resetInMs) ||
    resetInMs < 1 ||
    resetInMs > RATE_WINDOW_MS
  ) {
    throw internalError('Redis rate-window result is invalid');
  }
  return { count, resetInMs };
}
