import { Logger } from '@nestjs/common';

import { AppError, internalError } from '@/common/errors/app-error';
import {
  jitteredRetryAfterMs,
  outageRetryAfterMs,
} from '@/common/errors/retry-jitter';
import { stableOffsetMs } from '@/common/ids/stable-offset';
import { RedisHealthReporter } from '@/common/redis/redis-health-reporter';
import {
  RATE_WINDOW_MS,
  rateLimitStanding,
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
        REDIS_RATE_LIMIT_SCRIPT,
        3,
        organizationRateLimitKey(request.organizationId),
        sandboxApiKeyRateLimitKey(request.apiKeyId),
        sandboxEmbedRateLimitKey(request.apiKeyId),
        String(stableOffsetMs(request.organizationId, RATE_WINDOW_MS)),
        String(request.rateLimitRpm),
        request.sandboxRateLimitRpm === undefined
          ? ''
          : String(request.sandboxRateLimitRpm),
        String(stableOffsetMs(request.apiKeyId, RATE_WINDOW_MS)),
        request.sandboxEmbedRateLimitRpm === undefined
          ? ''
          : String(request.sandboxEmbedRateLimitRpm),
        String(stableOffsetMs(request.apiKeyId, RATE_WINDOW_MS)),
      );
      const verified = verifiedStandaloneRateReply(reply, request);
      this.health.reportRecovered();
      return {
        allowed: verified.retryReset === 0,
        ...(verified.retryReset === 0
          ? {}
          : {
              retryAfterMs: jitteredRetryAfterMs(
                verified.retryReset,
                this.random,
              ),
            }),
        standing: rateLimitStanding(
          request.rateLimitRpm,
          verified.organizationCount,
          { resetInMs: verified.organizationReset },
        ),
      };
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

/** One EVAL spends every window the request declares, in one Redis round trip. */
export const REDIS_RATE_LIMIT_SCRIPT = `${REDIS_RATE_WINDOW}
local organization_count, organization_reset = consume_rate(KEYS[1], tonumber(ARGV[1]))
local sandbox_count = 0
local sandbox_reset = 0
local sandbox_limit = tonumber(ARGV[3])
if sandbox_limit then
  sandbox_count, sandbox_reset = consume_rate(KEYS[2], tonumber(ARGV[4]))
end
local embed_count = 0
local embed_reset = 0
local embed_limit = tonumber(ARGV[5])
if embed_limit then
  embed_count, embed_reset = consume_rate(KEYS[3], tonumber(ARGV[6]))
end
local retry_reset = 0
if organization_count > tonumber(ARGV[2]) then
  retry_reset = organization_reset
end
if sandbox_limit and sandbox_count > sandbox_limit and sandbox_reset > retry_reset then
  retry_reset = sandbox_reset
end
if embed_limit and embed_count > embed_limit and embed_reset > retry_reset then
  retry_reset = embed_reset
end
return {
  organization_count,
  organization_reset,
  sandbox_count,
  sandbox_reset,
  embed_count,
  embed_reset,
  retry_reset,
}
`;

export function organizationRateLimitKey(organizationId: string): string {
  return `aihub:v3:rl:org:${organizationId}`;
}

/** Reuses the existing per-key bucket for the separate Sandbox ceiling. */
export function sandboxApiKeyRateLimitKey(apiKeyId: string): string {
  return `aihub:v2:rl:${apiKeyId}`;
}

/**
 * The Sandbox embed bound is one bucket per creating API key, so a caller
 * cannot raise it by opening more sessions. Its own namespace keeps the bucket
 * apart from the per-key cap bucket.
 */
export function sandboxEmbedRateLimitKey(apiKeyId: string): string {
  return `aihub:v2:rl:embed:${apiKeyId}`;
}

function verifiedStandaloneRateReply(
  reply: readonly number[],
  request: RateLimitRequest,
): {
  organizationCount: number;
  organizationReset: number;
  retryReset: number;
} {
  const [
    organizationCount,
    organizationReset,
    sandboxCount,
    sandboxReset,
    embedCount,
    embedReset,
    retryReset,
  ] = reply;
  if (
    reply.length !== 7 ||
    organizationCount === undefined ||
    organizationReset === undefined ||
    sandboxCount === undefined ||
    sandboxReset === undefined ||
    embedCount === undefined ||
    embedReset === undefined ||
    retryReset === undefined
  ) {
    throw internalError('Redis rate-window result is invalid');
  }
  const organization = verifiedRateReply([
    organizationCount,
    organizationReset,
  ]);
  let sandbox = { count: 0, resetInMs: 0 };
  if (request.sandboxRateLimitRpm === undefined) {
    if (sandboxCount !== 0 || sandboxReset !== 0) {
      throw internalError('Unexpected Sandbox rate-window result');
    }
  } else {
    sandbox = verifiedRateReply([sandboxCount, sandboxReset]);
  }
  let embed = { count: 0, resetInMs: 0 };
  if (request.sandboxEmbedRateLimitRpm === undefined) {
    if (embedCount !== 0 || embedReset !== 0) {
      throw internalError('Unexpected Sandbox embed rate-window result');
    }
  } else {
    embed = verifiedRateReply([embedCount, embedReset]);
  }
  const expectedRetryReset = Math.max(
    organization.count > request.rateLimitRpm ? organization.resetInMs : 0,
    request.sandboxRateLimitRpm !== undefined &&
      sandbox.count > request.sandboxRateLimitRpm
      ? sandbox.resetInMs
      : 0,
    request.sandboxEmbedRateLimitRpm !== undefined &&
      embed.count > request.sandboxEmbedRateLimitRpm
      ? embed.resetInMs
      : 0,
  );
  if (retryReset !== expectedRetryReset) {
    throw internalError('Redis rate-window result contradicts admission');
  }
  return {
    organizationCount: organization.count,
    organizationReset: organization.resetInMs,
    retryReset,
  };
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
