import { randomUUID } from 'node:crypto';

import { Logger } from '@nestjs/common';

import { AppError, internalError } from '@/common/errors/app-error';
import { RedisHealthReporter } from '@/common/redis/redis-health-reporter';
import { identityProviderUnavailable } from '@/modules/identity/shared/application/user-identity-errors';
import {
  type RedisIdentityClient,
  connectRedisIdentityClient,
} from '@/modules/identity/shared/infrastructure/redis/redis-identity-client';
import {
  type UserAssertionFailureBudgetDecision,
  type UserAssertionFailureBudgetPort,
  type UserAssertionFailureBudgetRequest,
} from '@/modules/identity/user-assertions/application/user-assertion-failure-budget.port';

const WINDOW_MS = 60_000;
const KEY_TTL_MS = 2 * WINDOW_MS;

/**
 * A sliding 60-second window of outstanding failed verifications. The check
 * and the insert are one script, so concurrent callers cannot both pass the
 * check: the reservations for one key never exceed its limit, in this process
 * or across processes sharing the Redis.
 */
export const RESERVE_ASSERTION_FAILURE_SCRIPT = `
local time = redis.call('TIME')
local now = tonumber(time[1]) * 1000 + math.floor(tonumber(time[2]) / 1000)
local cutoff = now - tonumber(ARGV[2])
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', cutoff)
local limit = tonumber(ARGV[1])
if redis.call('ZCARD', KEYS[1]) >= limit then
  local oldest = redis.call('ZRANGE', KEYS[1], 0, 0, 'WITHSCORES')
  local retry = tonumber(ARGV[2])
  if oldest[2] then retry = tonumber(oldest[2]) + tonumber(ARGV[2]) - now end
  if retry < 1 then retry = 1 end
  return -retry
end
redis.call('ZADD', KEYS[1], now, ARGV[3])
redis.call('PEXPIRE', KEYS[1], ARGV[4])
return 1
`;

/** Removes exactly the reservation it is given; a missing member is a no-op. */
export const RELEASE_ASSERTION_FAILURE_SCRIPT = `
return redis.call('ZREM', KEYS[1], ARGV[1])
`;

export function userAssertionFailureBudgetKey(keyId: string): string {
  return `aihub:v1:assertion-failure:${keyId}`;
}

export class RedisUserAssertionFailureBudget
  implements UserAssertionFailureBudgetPort
{
  private readonly client: RedisIdentityClient | undefined;
  private readonly health: RedisHealthReporter;

  constructor(
    url: string,
    client?: RedisIdentityClient,
    logger: Pick<Logger, 'warn' | 'log'> = new Logger(
      RedisUserAssertionFailureBudget.name,
    ),
  ) {
    this.client = client ?? connectRedisIdentityClient(url);
    this.health = new RedisHealthReporter(
      'user_assertion_failure_budget',
      'invalid Signed User Assertion budget',
      logger,
      'refusing assertion verification until it recovers',
    );
  }

  async reserve(
    request: UserAssertionFailureBudgetRequest,
  ): Promise<UserAssertionFailureBudgetDecision> {
    if (
      !Number.isSafeInteger(request.limit) ||
      request.limit <= 0 ||
      request.keyId.trim().length === 0
    ) {
      throw internalError('Assertion failure budget input is invalid');
    }

    const client = this.client;
    const key = userAssertionFailureBudgetKey(request.keyId);
    if (client === undefined) {
      this.health.reportDegraded();
      throw this.unavailableError();
    }

    const member = randomUUID();
    let reply: number;
    try {
      reply = await client.eval(
        RESERVE_ASSERTION_FAILURE_SCRIPT,
        1,
        key,
        request.limit,
        WINDOW_MS,
        member,
        KEY_TTL_MS,
      );
    } catch (error) {
      this.health.reportDegraded(error);
      throw this.unavailableError(error);
    }
    if (!Number.isSafeInteger(reply) || reply === 0) {
      this.health.reportDegraded('Invalid assertion failure budget reply');
      throw this.unavailableError();
    }
    this.health.reportRecovered();

    if (reply < 0) {
      return { allowed: false, retryAfterMs: -reply };
    }

    return {
      allowed: true,
      reservation: {
        release: async () => {
          try {
            await client.eval(RELEASE_ASSERTION_FAILURE_SCRIPT, 1, key, member);
          } catch {
            // A held reservation only under-admits until the window expires.
          }
        },
      },
    };
  }

  async onModuleDestroy(): Promise<void> {
    await this.client?.quit().catch(() => undefined);
  }

  private unavailableError(cause?: unknown): AppError {
    // No retry hint: the published table attaches one only to a JWKS-source
    // failure or cooldown, and a budget-counter outage is neither.
    return identityProviderUnavailable(cause);
  }
}
