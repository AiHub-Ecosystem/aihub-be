import { createHash } from 'node:crypto';

import { Logger } from '@nestjs/common';

import { AppError, internalError } from '@/common/errors/app-error';
import {
  jitteredRetryAfterMs,
  outageRetryAfterMs,
} from '@/common/errors/retry-jitter';
import { RedisHealthReporter } from '@/common/redis/redis-health-reporter';
import {
  type GcraParameters,
  gcraParameters,
} from '@/modules/gateway/admission/application/gcra-rate-limit';
import { RATE_WINDOW_MS } from '@/modules/gateway/admission/application/rate-limit-window';
import type {
  RateLimitDecision,
  RateLimitRequest,
  RateLimitStanding,
  RateLimiterPort,
} from '@/modules/gateway/admission/application/rate-limiter.port';

/**
 * Evaluation prototype for #1032: an atomic Redis GCRA limiter beside the
 * fixed-window `RedisRateLimiter`. It implements the same `RateLimiterPort`
 * decision shape but is not wired into any module composition root; ADR-0269
 * records the evaluation decision.
 *
 * The Redis script reads Redis `TIME` in integer microseconds, validates the
 * retained TAT, and updates it in one execution. The state is one string key
 * per Organization holding the TAT in microseconds, expiring at the TAT itself:
 * once `now >= TAT` a missing key and a retained key evaluate identically, so
 * the expiry cannot reopen burst allowance early.
 */
export const REDIS_GCRA_RATE_LIMIT_SCRIPT = `
local clock = redis.call('TIME')
local now = tonumber(clock[1]) * 1000000 + tonumber(clock[2])
local interval = tonumber(ARGV[1])
local tolerance = tonumber(ARGV[2])
local cost = tonumber(ARGV[3])
if not interval or interval <= 0 or interval ~= math.floor(interval)
  or not tolerance or tolerance < 0 or tolerance ~= math.floor(tolerance)
  or not cost or cost < 1 or cost ~= math.floor(cost) then
  error('Invalid GCRA arguments')
end
local burst = math.floor(tolerance / interval) + 1
if cost > burst then error('Invalid GCRA arguments') end
local raw = redis.call('GET', KEYS[1])
local tat = now
if raw ~= false then
  if type(raw) ~= 'string' or not string.match(raw, '^%d+$') then
    error('Invalid retained GCRA state')
  end
  tat = tonumber(raw)
  if not tat or tat < 0 or tat > 9007199254740991 then
    error('Invalid retained GCRA state')
  end
end
local effective = tat
if effective < now then effective = now end
local required = effective + (cost - 1) * interval
local allowed = required <= now + tolerance
local next_tat = tat
local retry_ms = 0
if allowed then
  next_tat = effective + cost * interval
  local ttl_ms = math.ceil((next_tat - now) / 1000)
  if ttl_ms < 1 then ttl_ms = 1 end
  redis.call('SET', KEYS[1], string.format('%d', next_tat), 'PX', ttl_ms)
else
  retry_ms = math.ceil((required - now - tolerance) / 1000)
end
local remaining = math.floor((now + tolerance - next_tat) / interval) + 1
if remaining < 0 then remaining = 0 end
if remaining > burst then remaining = burst end
local reset_ms = math.ceil((next_tat - now) / 1000)
if reset_ms < 1 then reset_ms = 1 end
if reset_ms > ${RATE_WINDOW_MS} then reset_ms = ${RATE_WINDOW_MS} end
return { allowed and 1 or 0, retry_ms, remaining, reset_ms }
`;

/**
 * Redis script-cache identity is SHA-1 by protocol (EVALSHA), not a security
 * primitive. The prototype keeps one digest per process so every admission
 * uses EVALSHA unless Redis confirms the script cache was lost.
 */
export const REDIS_GCRA_RATE_LIMIT_SCRIPT_SHA = createHash('sha1')
  .update(REDIS_GCRA_RATE_LIMIT_SCRIPT)
  .digest('hex');

/**
 * The gateway client's command timeout is 400 ms, so a recovery EVAL started
 * with less remaining request budget than that can finish after the caller's
 * deadline. Recovery is attempted only when the budget covers one bounded
 * command; otherwise the request fails closed.
 */
export const GCRA_SCRIPT_RECOVERY_MIN_BUDGET_MS = 400;

export interface GcraRateLimitRequest extends RateLimitRequest {
  /** Request cost in units; defaults to 1 and may not exceed the burst. */
  readonly costUnits?: number;
  /** Absolute epoch-millisecond request deadline, used only to bound NOSCRIPT recovery. */
  readonly deadlineMs?: number;
}

export interface RedisGcraScriptClient {
  evalShaNumbers(
    sha: string,
    numberOfKeys: number,
    ...args: readonly (string | number)[]
  ): Promise<readonly number[]>;
  evalNumbers(
    script: string,
    numberOfKeys: number,
    ...args: readonly (string | number)[]
  ): Promise<readonly number[]>;
}

function isNoScriptError(error: unknown): boolean {
  return error instanceof Error && /\bNOSCRIPT\b/u.test(error.message);
}

export function gcraRateLimitKey(organizationId: string): string {
  // Evaluation namespace: keeps prototype state apart from the production
  // `aihub:v3:rl:org:<organizationId>` fixed-window hash.
  return `aihub:eval:gcra:rl:org:${organizationId}`;
}

export interface VerifiedGcraReply {
  readonly allowed: boolean;
  readonly retryMs: number;
  readonly standing: RateLimitStanding;
}

/** A reply that does not match the script contract fails closed. */
export function verifiedGcraReply(
  reply: readonly number[],
  limit: number,
): VerifiedGcraReply {
  const [allowedFlag, retryMs, remaining, resetInMs] = reply;
  if (
    reply.length !== 4 ||
    (allowedFlag !== 0 && allowedFlag !== 1) ||
    retryMs === undefined ||
    !Number.isSafeInteger(retryMs) ||
    retryMs < 0 ||
    remaining === undefined ||
    !Number.isSafeInteger(remaining) ||
    remaining < 0 ||
    remaining > limit ||
    resetInMs === undefined ||
    !Number.isSafeInteger(resetInMs) ||
    resetInMs < 1 ||
    resetInMs > RATE_WINDOW_MS ||
    (allowedFlag === 1 ? retryMs !== 0 : retryMs < 1)
  ) {
    throw internalError('Redis GCRA rate-limit result is invalid');
  }
  return {
    allowed: allowedFlag === 1,
    retryMs,
    standing: { limit, remaining, resetInMs },
  };
}

export class RedisGcraRateLimiter implements RateLimiterPort {
  private readonly health: RedisHealthReporter;

  constructor(
    private readonly client: RedisGcraScriptClient | undefined,
    private readonly random: () => number = Math.random,
    private readonly now: () => number = Date.now,
    logger: Pick<Logger, 'warn' | 'log'> = new Logger(
      RedisGcraRateLimiter.name,
    ),
  ) {
    this.health = new RedisHealthReporter(
      'rate_limit',
      'GCRA rate limiter',
      logger,
      'refusing requests until it recovers',
    );
  }

  async consume(request: GcraRateLimitRequest): Promise<RateLimitDecision> {
    if (request.sandboxRateLimitRpm !== undefined) {
      throw new RangeError(
        'The GCRA evaluation does not enforce the Sandbox per-key cap',
      );
    }
    const parameters = gcraParameters(request.rateLimitRpm);
    const costUnits = request.costUnits ?? 1;
    if (
      !Number.isSafeInteger(costUnits) ||
      costUnits < 1 ||
      costUnits > parameters.burstUnits
    ) {
      throw new RangeError(
        'GCRA request cost must be an integer within the burst',
      );
    }

    const client = this.client;
    if (client === undefined) {
      this.health.reportDegraded();
      throw this.unavailableError();
    }

    try {
      const reply = await this.evaluate(
        client,
        gcraRateLimitKey(request.organizationId),
        parameters,
        costUnits,
        request.deadlineMs,
      );
      const verified = verifiedGcraReply(reply, request.rateLimitRpm);
      this.health.reportRecovered();
      if (verified.allowed) {
        return { allowed: true, standing: verified.standing };
      }
      return {
        allowed: false,
        retryAfterMs: jitteredRetryAfterMs(verified.retryMs, this.random),
        standing: verified.standing,
      };
    } catch (error) {
      this.health.reportDegraded(error);
      throw this.unavailableError(error);
    }
  }

  private async evaluate(
    client: RedisGcraScriptClient,
    key: string,
    parameters: GcraParameters,
    costUnits: number,
    deadlineMs: number | undefined,
  ): Promise<readonly number[]> {
    const args = [
      key,
      parameters.emissionIntervalUs,
      parameters.toleranceUs,
      costUnits,
    ] as const;
    try {
      return await client.evalShaNumbers(
        REDIS_GCRA_RATE_LIMIT_SCRIPT_SHA,
        1,
        ...args,
      );
    } catch (error) {
      // Only a confirmed NOSCRIPT proves the command did not execute. A
      // timeout or lost reply may have consumed a permit, so it is never
      // replayed as if nothing happened.
      if (!isNoScriptError(error) || !this.hasRecoveryBudget(deadlineMs)) {
        throw error;
      }
      return client.evalNumbers(REDIS_GCRA_RATE_LIMIT_SCRIPT, 1, ...args);
    }
  }

  private hasRecoveryBudget(deadlineMs: number | undefined): boolean {
    if (deadlineMs === undefined) return true;
    return deadlineMs - this.now() >= GCRA_SCRIPT_RECOVERY_MIN_BUDGET_MS;
  }

  private unavailableError(cause?: unknown): AppError {
    return new AppError({
      code: 'REDIS_UNAVAILABLE',
      message: 'Rate-limit controls are temporarily unavailable',
      retryable: true,
      retryAfterMs: outageRetryAfterMs(this.random),
      diagnostic: 'gcra-rate-limit-redis-unavailable',
      ...(cause === undefined ? {} : { cause }),
    });
  }
}
