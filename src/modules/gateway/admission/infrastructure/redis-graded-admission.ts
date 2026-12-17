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
  organizationRateLimitKey,
  sandboxApiKeyRateLimitKey,
  verifiedRateReply,
} from './redis-rate-limiter';

const QUOTA_COUNTER_MISSING = 5;

// The count and authoritative reset feed the RateLimit header fields.
export const GRADED_ADMISSION_SCRIPT = `
${REDIS_RATE_WINDOW}
local rate_count = 0
local rate_reset = 0
local sandbox_count = 0
local sandbox_reset = 0
local retry_reset = 0
local function admit()
local first_key, repeats_key, seen_key, quota_key = KEYS[2], KEYS[3], KEYS[4], KEYS[5]
if ARGV[11] ~= '' and redis.call('EXISTS', quota_key) == 0 then return 5 end

rate_count, rate_reset = consume_rate(KEYS[1], tonumber(ARGV[12]))
local sandbox_limit = tonumber(ARGV[13])
if sandbox_limit then
  sandbox_count, sandbox_reset = consume_rate(KEYS[6], tonumber(ARGV[14]))
end
local organization_over = rate_count > tonumber(ARGV[1])
local sandbox_over = sandbox_limit and sandbox_count > sandbox_limit
if organization_over then
  retry_reset = rate_reset
  if sandbox_over and sandbox_reset > retry_reset then retry_reset = sandbox_reset end
  return 1
end
if sandbox_over then
  retry_reset = sandbox_reset
  return 6
end

if ARGV[2] == '1' then
  local clock = redis.call('TIME')
  local now = tonumber(clock[1]) * 1000 + math.floor(tonumber(clock[2]) / 1000)
  local cutoff = now - tonumber(ARGV[6])
  redis.call('ZREMRANGEBYSCORE', first_key, '-inf', cutoff)
  redis.call('ZREMRANGEBYSCORE', repeats_key, '-inf', cutoff)
  redis.call('ZREMRANGEBYSCORE', seen_key, '-inf', now)
  local seen = redis.call('ZSCORE', seen_key, ARGV[3])
  if not seen then
    redis.call('ZADD', seen_key, now + tonumber(ARGV[8]), ARGV[3])
    local cap = tonumber(ARGV[5])
    if cap and cap > 0 then
      redis.call('ZREMRANGEBYRANK', seen_key, 0, -(cap + 1))
    end
    redis.call('ZADD', first_key, now, ARGV[4])
    redis.call('EXPIRE', first_key, tonumber(ARGV[7]))
    redis.call('EXPIRE', repeats_key, tonumber(ARGV[7]))
    redis.call('EXPIRE', seen_key, tonumber(ARGV[9]))
  else
    local first_attempts = redis.call('ZCARD', first_key)
    local admitted_repeats = redis.call('ZCARD', repeats_key)
    local allowance = math.max(1, math.floor(tonumber(ARGV[10]) * first_attempts))
    if admitted_repeats >= allowance then
      redis.call('EXPIRE', first_key, tonumber(ARGV[7]))
      redis.call('EXPIRE', repeats_key, tonumber(ARGV[7]))
      redis.call('EXPIRE', seen_key, tonumber(ARGV[9]))
      return 2
    end
    redis.call('ZADD', repeats_key, now, ARGV[4])
    redis.call('EXPIRE', first_key, tonumber(ARGV[7]))
    redis.call('EXPIRE', repeats_key, tonumber(ARGV[7]))
    redis.call('EXPIRE', seen_key, tonumber(ARGV[9]))
  end
end

if ARGV[11] ~= '' then
  local count = tonumber(redis.call('GET', quota_key))
  local quota = tonumber(ARGV[11])
  if not count or count < 0 or count ~= math.floor(count) or not quota then return 4 end
  if count >= quota then return 3 end
end

return 0
end

local result = admit()
return {result, rate_count, rate_reset, sandbox_count, sandbox_reset, retry_reset}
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
    let [result, rateCount, resetInMs, , , retryResetInMs] =
      await evaluate(quota);
    let quotaUnverified = false;
    // The script stops before any write when the quota counter is missing,
    // so it can run again once the counter is rebuilt (#371).
    if (result === QUOTA_COUNTER_MISSING) {
      if (this.seeder !== undefined) {
        try {
          await this.seeder.seed(request.organizationId, new Date(now));
          [result, rateCount, resetInMs, , , retryResetInMs] =
            await evaluate(quota);
        } catch (cause) {
          if (cause instanceof AppError) throw cause;
          if (request.hardStopOnQuota) throw quotaUnverifiableError();
          [result, rateCount, resetInMs, , , retryResetInMs] =
            await evaluate(null);
          quotaUnverified = true;
        }
      }
      if (result === QUOTA_COUNTER_MISSING) {
        if (request.hardStopOnQuota) throw quotaUnverifiableError();
        [result, rateCount, resetInMs, , , retryResetInMs] =
          await evaluate(null);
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
      case 6:
        return {
          stage: 'rate_limit',
          retryAfterMs: jitteredRetryAfterMs(retryResetInMs, this.random),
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
  ): Promise<readonly [number, number, number, number, number, number]> {
    const retryPrefix = `aihub:v1:org-retry:{${digest(request.organizationId)}}`;
    const applyRetryBudget = request.idempotencyKey !== undefined;
    const policy = request.retryBudgetPolicy;
    let reply: readonly number[];
    try {
      reply = await client.evalNumbers(
        GRADED_ADMISSION_SCRIPT,
        6,
        organizationRateLimitKey(request.organizationId),
        `${retryPrefix}:first`,
        `${retryPrefix}:repeats`,
        `${retryPrefix}:seen`,
        quotaKeyForMonth(
          request.organizationId,
          quotaPeriod(new Date(now)).key,
        ),
        sandboxApiKeyRateLimitKey(request.apiKeyId),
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
        String(stableOffsetMs(request.organizationId, RATE_WINDOW_MS)),
        request.sandboxRateLimitRpm === undefined
          ? ''
          : String(request.sandboxRateLimitRpm),
        String(stableOffsetMs(request.apiKeyId, RATE_WINDOW_MS)),
      );
    } catch (cause) {
      this.health.reportDegraded();
      throw redisUnavailable(cause, this.random);
    }
    const [
      result,
      rateCount,
      resetInMs,
      sandboxCount,
      sandboxResetInMs,
      retryResetInMs,
    ] = reply;
    try {
      if (
        reply.length !== 6 ||
        result === undefined ||
        !Number.isInteger(result) ||
        result < 0 ||
        result > 6 ||
        rateCount === undefined ||
        resetInMs === undefined ||
        sandboxCount === undefined ||
        sandboxResetInMs === undefined ||
        retryResetInMs === undefined
      ) {
        throw internalError('Redis graded admission result is invalid');
      }
      if (result === QUOTA_COUNTER_MISSING) {
        if (
          rateCount !== 0 ||
          resetInMs !== 0 ||
          sandboxCount !== 0 ||
          sandboxResetInMs !== 0 ||
          retryResetInMs !== 0
        ) {
          throw internalError('Missing quota result wrote rate state');
        }
      } else {
        const organization = verifiedRateReply([rateCount, resetInMs]);
        let sandbox = { count: 0, resetInMs: 0 };
        if (request.sandboxRateLimitRpm === undefined) {
          if (sandboxCount !== 0 || sandboxResetInMs !== 0) {
            throw internalError('Unexpected Sandbox rate-window result');
          }
        } else {
          sandbox = verifiedRateReply([sandboxCount, sandboxResetInMs]);
        }
        const organizationExceeded = organization.count > request.rateLimitRpm;
        const sandboxExceeded =
          request.sandboxRateLimitRpm !== undefined &&
          sandbox.count > request.sandboxRateLimitRpm;
        const rateResult = organizationExceeded ? 1 : sandboxExceeded ? 6 : 0;
        const expectedRetryReset = Math.max(
          organizationExceeded ? organization.resetInMs : 0,
          sandboxExceeded ? sandbox.resetInMs : 0,
        );
        if (
          ([0, 1, 6].includes(result) && result !== rateResult) ||
          (![0, 1, 6].includes(result) && rateResult !== 0) ||
          retryResetInMs !== expectedRetryReset
        ) {
          throw internalError('Redis rate result contradicts admission');
        }
      }
    } catch (cause) {
      this.health.reportDegraded();
      throw redisUnavailable(cause, this.random);
    }
    return [
      result,
      rateCount,
      resetInMs,
      sandboxCount,
      sandboxResetInMs,
      retryResetInMs,
    ];
  }
}
