import { createHash } from 'node:crypto';

import { Logger } from '@nestjs/common';

import { AppError, internalError } from '@/common/errors/app-error';
import {
  jitteredRetryAfterMs,
  outageRetryAfterMs,
} from '@/common/errors/retry-jitter';
import { stableOffsetMs } from '@/common/ids/stable-offset';
import { RedisHealthReporter } from '@/common/redis/redis-health-reporter';
import type {
  GradedAdmissionDecision,
  GradedAdmissionPort,
  GradedAdmissionRequest,
} from '@/modules/gateway/admission/application/graded-admission.port';
import {
  RATE_WINDOW_MS,
  rateLimitStanding,
} from '@/modules/gateway/admission/application/rate-limit-window';
import type { RedisGatewayClient } from '@/modules/gateway/shared/infrastructure/redis-gateway.client';
import {
  type QuotaCounterSeedPort,
  quotaKeyForMonth,
  quotaPeriod,
  quotaUnverifiableError,
} from '@/modules/metering/public/quota-counter';
import {
  REDIS_RATE_WINDOW,
  rateLimitKey,
  verifiedRateReply,
} from './redis-rate-limiter';

const QUOTA_COUNTER_MISSING = 5;

// The count and authoritative reset feed the RateLimit header fields.
export const GRADED_ADMISSION_SCRIPT = `
${REDIS_RATE_WINDOW}
local rate_count = 0
local rate_reset = 0
local function admit()
if ARGV[11] ~= '' and redis.call('EXISTS', KEYS[5]) == 0 then return 5 end

rate_count, rate_reset = consume_rate(KEYS[1], tonumber(ARGV[12]))
if rate_count > tonumber(ARGV[1]) then return 1 end

if ARGV[2] == '1' then
  local clock = redis.call('TIME')
  local now = tonumber(clock[1]) * 1000 + math.floor(tonumber(clock[2]) / 1000)
  local cutoff = now - tonumber(ARGV[6])
  redis.call('ZREMRANGEBYSCORE', KEYS[2], '-inf', cutoff)
  redis.call('ZREMRANGEBYSCORE', KEYS[3], '-inf', cutoff)
  redis.call('ZREMRANGEBYSCORE', KEYS[4], '-inf', now)
  local seen = redis.call('ZSCORE', KEYS[4], ARGV[3])
  if not seen then
    redis.call('ZADD', KEYS[4], now + tonumber(ARGV[8]), ARGV[3])
    local cap = tonumber(ARGV[5])
    if cap and cap > 0 then
      redis.call('ZREMRANGEBYRANK', KEYS[4], 0, -(cap + 1))
    end
    redis.call('ZADD', KEYS[2], now, ARGV[4])
    redis.call('EXPIRE', KEYS[2], tonumber(ARGV[7]))
    redis.call('EXPIRE', KEYS[3], tonumber(ARGV[7]))
    redis.call('EXPIRE', KEYS[4], tonumber(ARGV[9]))
  else
    local first_attempts = redis.call('ZCARD', KEYS[2])
    local admitted_repeats = redis.call('ZCARD', KEYS[3])
    local allowance = math.max(1, math.floor(tonumber(ARGV[10]) * first_attempts))
    if admitted_repeats >= allowance then
      redis.call('EXPIRE', KEYS[2], tonumber(ARGV[7]))
      redis.call('EXPIRE', KEYS[3], tonumber(ARGV[7]))
      redis.call('EXPIRE', KEYS[4], tonumber(ARGV[9]))
      return 2
    end
    redis.call('ZADD', KEYS[3], now, ARGV[4])
    redis.call('EXPIRE', KEYS[2], tonumber(ARGV[7]))
    redis.call('EXPIRE', KEYS[3], tonumber(ARGV[7]))
    redis.call('EXPIRE', KEYS[4], tonumber(ARGV[9]))
  end
end

if ARGV[11] ~= '' then
  local count = tonumber(redis.call('GET', KEYS[5]))
  local quota = tonumber(ARGV[11])
  if not count or count < 0 or count ~= math.floor(count) or not quota then return 4 end
  if count >= quota then return 3 end
end

return 0
end

local result = admit()
return {result, rate_count, rate_reset}
`;

export type RedisGradedAdmissionClient = Pick<
  RedisGatewayClient,
  'evalNumbers'
>;

interface LoggerLike {
  warn(fields: Record<string, unknown>): void;
  log(fields: Record<string, unknown>): void;
}

function digest(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function redisUnavailable(
  cause?: unknown,
  random: () => number = Math.random,
): AppError {
  return new AppError({
    code: 'REDIS_UNAVAILABLE',
    message: 'Grading controls are temporarily unavailable',
    retryable: true,
    retryAfterMs: outageRetryAfterMs(random),
    diagnostic: 'graded-admission-redis-unavailable',
    ...(cause === undefined ? {} : { cause }),
  });
}

export class RedisGradedAdmission implements GradedAdmissionPort {
  private readonly health: RedisHealthReporter;

  constructor(
    private readonly client: RedisGradedAdmissionClient | undefined,
    private readonly now: () => number = () => Date.now(),
    private readonly random: () => number = Math.random,
    logger: LoggerLike = new Logger(RedisGradedAdmission.name),
    private readonly seeder?: QuotaCounterSeedPort,
  ) {
    this.health = new RedisHealthReporter(
      'graded_admission',
      'graded admission',
      logger,
      'refusing requests until it recovers',
    );
  }

  async consume(
    request: GradedAdmissionRequest,
  ): Promise<GradedAdmissionDecision> {
    const client = this.client;
    if (client === undefined) {
      this.health.reportDegraded();
      throw redisUnavailable(undefined, this.random);
    }

    const now = this.now();
    const quota = request.monthlyRequestQuota;
    const evaluate = async (checkedQuota: number | null) =>
      this.evaluate(client, request, now, checkedQuota);
    let [result, rateCount, resetInMs] = await evaluate(quota);
    let quotaUnverified = false;
    // The script stops before any write when the quota counter is missing,
    // so it can run again once the counter is rebuilt (#371).
    if (result === QUOTA_COUNTER_MISSING) {
      if (this.seeder !== undefined) {
        try {
          await this.seeder.seed(request.organizationId, new Date(now));
          [result, rateCount, resetInMs] = await evaluate(quota);
        } catch (cause) {
          if (cause instanceof AppError) throw cause;
          if (request.hardStopOnQuota) throw quotaUnverifiableError();
          [result, rateCount, resetInMs] = await evaluate(null);
          quotaUnverified = true;
        }
      }
      if (result === QUOTA_COUNTER_MISSING) {
        if (request.hardStopOnQuota) throw quotaUnverifiableError();
        [result, rateCount, resetInMs] = await evaluate(null);
        quotaUnverified = true;
      }
    }

    this.health.reportRecovered();
    const rate = rateLimitStanding(request.rateLimitRpm, rateCount, {
      resetInMs,
    });
    switch (result) {
      case 0:
        return quotaUnverified
          ? { stage: 'admitted', quotaUnverified: true, rate }
          : { stage: 'admitted', rate };
      case 1:
        return {
          stage: 'rate_limit',
          retryAfterMs: jitteredRetryAfterMs(resetInMs, this.random),
          rate,
        };
      case 2:
        return {
          stage: 'retry_budget',
          retryAfterMs: jitteredRetryAfterMs(
            request.retryBudgetPolicy.windowMs,
            this.random,
          ),
          rate,
        };
      case 3:
        return { stage: 'quota', quota: quota ?? 0, rate };
      case 4:
      default:
        this.health.reportDegraded();
        throw redisUnavailable(
          internalError('Redis graded admission result is invalid'),
          this.random,
        );
    }
  }

  private async evaluate(
    client: RedisGradedAdmissionClient,
    request: GradedAdmissionRequest,
    now: number,
    quota: number | null,
  ): Promise<readonly [number, number, number]> {
    const retryPrefix = `aihub:v1:org-retry:{${digest(request.organizationId)}}`;
    const applyRetryBudget = request.idempotencyKey !== undefined;
    const policy = request.retryBudgetPolicy;
    let reply: readonly number[];
    try {
      reply = await client.evalNumbers(
        GRADED_ADMISSION_SCRIPT,
        5,
        rateLimitKey(request.apiKeyId),
        `${retryPrefix}:first`,
        `${retryPrefix}:repeats`,
        `${retryPrefix}:seen`,
        quotaKeyForMonth(
          request.organizationId,
          quotaPeriod(new Date(now)).key,
        ),
        String(request.rateLimitRpm),
        applyRetryBudget ? '1' : '0',
        applyRetryBudget
          ? digest(`${request.operation}\u0000${request.idempotencyKey}`)
          : '',
        request.requestId,
        String(policy.seenKeyCap),
        String(policy.windowMs),
        String(policy.windowTtlSeconds),
        String(policy.retentionMs),
        String(policy.retentionTtlSeconds),
        String(policy.repeatAllowanceRatio),
        quota === null ? '' : String(quota),
        String(stableOffsetMs(request.apiKeyId, RATE_WINDOW_MS)),
      );
    } catch (cause) {
      this.health.reportDegraded();
      throw redisUnavailable(cause, this.random);
    }
    const [result, rateCount, resetInMs] = reply;
    try {
      if (
        reply.length !== 3 ||
        result === undefined ||
        !Number.isInteger(result) ||
        result < 0 ||
        result > 5
      ) {
        throw internalError('Redis graded admission result is invalid');
      }
      if (result === QUOTA_COUNTER_MISSING) {
        if (rateCount !== 0 || resetInMs !== 0)
          throw internalError('Missing quota result wrote rate state');
      } else {
        verifiedRateReply(reply.slice(1));
        if ((result === 1) !== (rateCount ?? 0) > request.rateLimitRpm) {
          throw internalError('Redis rate result contradicts admission');
        }
      }
    } catch (cause) {
      this.health.reportDegraded();
      throw redisUnavailable(cause, this.random);
    }
    if (
      result === undefined ||
      rateCount === undefined ||
      resetInMs === undefined
    )
      throw redisUnavailable(undefined, this.random);
    return [result, rateCount, resetInMs];
  }
}
