import { createHash } from 'node:crypto';

import { internalError } from '@/common/errors/app-error';
import { Logger, type OnApplicationShutdown } from '@nestjs/common';
import { Counter } from '@prometheus-io/client';

import { isUsableCount } from '@/common/counts/is-usable-count';
import { safeNonNegativeCount } from '@/common/counts/safe-non-negative-count';
import { registry } from '@/common/observability/metrics/metrics';
import { RedisHealthReporter } from '@/common/redis/redis-health-reporter';
import type {
  QuotaCounterPort,
  QuotaCounterRequest,
  QuotaCounterSeedPort,
  QuotaCounterSpendRequest,
  QuotaIncrementResult,
} from '@/modules/metering/quota/application/quota-counter.port';
import { quotaKeyForMonth } from '@/modules/metering/quota/application/quota-key';
import { quotaPeriod } from '@/modules/metering/quota/application/quota-period';
import type { RedisMeteringClient } from './redis-metering.client';

export const QUOTA_TTL_SECONDS = 40 * 24 * 60 * 60;
// shortcut: 16,384 claims per Organization/month; revisit with measured Redis member memory.
export const QUOTA_SPEND_MAX_MEMBERS = 16_384;

const spendCapacityReached = new Counter({
  name: 'aihub_quota_spend_idempotency_capacity_reached_total',
  help: 'Quota spend increments refused because an Organization/month idempotency set reached its member limit.',
  registers: [registry],
});

export type RedisQuotaCounterClient = Pick<
  RedisMeteringClient,
  'eval' | 'get' | 'quit'
>;

interface LoggerLike {
  warn(fields: Record<string, unknown>): void;
  log(fields: Record<string, unknown>): void;
}

function monthKey(organizationId: string, now: Date): string {
  return quotaKeyForMonth(organizationId, quotaPeriod(now).key);
}

function parseCount(value: string): number {
  const count = safeNonNegativeCount(value);
  if (count === undefined || !isUsableCount(count)) {
    throw internalError('Redis quota counter value is invalid');
  }
  return count;
}

function unavailable(): Error {
  return internalError('Redis quota counter is unavailable');
}

// A full set stays full until its TTL expires so existing request claims keep
// their retry protection while later usage is reconciled from PostgreSQL.
const INCREMENT_ONCE_SCRIPT = `
if redis.call('SISMEMBER', KEYS[2], ARGV[1]) == 1 then return 0 end
if redis.call('SCARD', KEYS[2]) >= tonumber(ARGV[3]) then return -2 end
redis.call('SADD', KEYS[2], ARGV[1])
redis.call('EXPIRE', KEYS[2], ARGV[2])
if redis.call('EXISTS', KEYS[1]) == 0 then return -1 end
return redis.call('INCR', KEYS[1])
`;

const INCREMENT_CLAIMED_SCRIPT = `
if redis.call('EXISTS', KEYS[1]) == 0 then return -1 end
return redis.call('INCR', KEYS[1])
`;

const RELEASE_SCRIPT = `
if redis.call('SREM', KEYS[2], ARGV[1]) == 0 then return 0 end
if redis.call('EXISTS', KEYS[1]) == 0 then return 0 end
if tonumber(redis.call('GET', KEYS[1])) <= 0 then return 0 end
return redis.call('DECR', KEYS[1])
`;

function spendKeyForMonth(organizationId: string, now: Date): string {
  return `aihub:v1:quota-spent:${organizationId}:${quotaPeriod(now).key}`;
}

function spendMember(requestId: string): string {
  return createHash('sha256').update(requestId).digest('hex');
}

export class RedisQuotaCounter
  implements QuotaCounterPort, OnApplicationShutdown
{
  private readonly client: RedisQuotaCounterClient | undefined;
  private readonly now: () => Date;
  private readonly health: RedisHealthReporter;

  constructor(
    client: RedisQuotaCounterClient | undefined,
    now: () => Date = () => new Date(),
    logger: LoggerLike = new Logger(RedisQuotaCounter.name),
    private readonly seeder?: QuotaCounterSeedPort,
  ) {
    this.client = client;
    this.now = now;
    this.health = new RedisHealthReporter(
      'quota',
      'quota counter',
      logger,
      'quota admission will use its configured outage policy',
    );
  }

  async read(request: QuotaCounterRequest): Promise<number> {
    if (this.client === undefined) {
      this.health.reportDegraded();
      throw unavailable();
    }

    try {
      const now = request.occurredAt ?? this.now();
      const key = monthKey(request.organizationId, now);
      let value = await this.client.get(key);
      // A missing counter is not zero usage: rebuild it from durable usage,
      // or let the caller treat the quota as unverified.
      if (value === null && this.seeder !== undefined) {
        await this.seeder.seed(request.organizationId, now);
        value = await this.client.get(key);
      }
      if (value === null) {
        throw internalError('Redis quota counter is missing');
      }
      const count = parseCount(value);
      this.health.reportRecovered();
      return count;
    } catch (error) {
      this.health.reportDegraded();
      throw error;
    }
  }

  async increment(
    request: QuotaCounterSpendRequest,
  ): Promise<QuotaIncrementResult> {
    if (this.client === undefined) {
      this.health.reportDegraded();
      throw unavailable();
    }

    const client = this.client;
    try {
      const now = request.occurredAt ?? this.now();
      const key = monthKey(request.organizationId, now);
      const spend = spendKeyForMonth(request.organizationId, now);
      const digest = spendMember(request.requestId);
      let result = await client.eval(
        INCREMENT_ONCE_SCRIPT,
        2,
        key,
        spend,
        digest,
        String(QUOTA_TTL_SECONDS),
        String(QUOTA_SPEND_MAX_MEMBERS),
      );
      if (result === -2) {
        spendCapacityReached.inc();
        throw internalError('Redis quota spend idempotency capacity reached');
      }
      if (result === -1) {
        if (this.seeder === undefined) {
          throw internalError('Redis quota counter is missing');
        }
        await this.seeder.seed(request.organizationId, now);
        result = await client.eval(INCREMENT_CLAIMED_SCRIPT, 1, key);
        if (result === -1) {
          throw internalError('Redis quota counter is missing');
        }
      }
      if (result === 0) return 'already';
      if (!isUsableCount(result)) {
        throw internalError('Redis quota counter result is invalid');
      }

      this.health.reportRecovered();
      return 'counted';
    } catch (error) {
      this.health.reportDegraded();
      throw error;
    }
  }

  async release(request: QuotaCounterSpendRequest): Promise<void> {
    if (this.client === undefined) {
      this.health.reportDegraded();
      throw unavailable();
    }

    try {
      const now = request.occurredAt ?? this.now();
      await this.client.eval(
        RELEASE_SCRIPT,
        2,
        monthKey(request.organizationId, now),
        spendKeyForMonth(request.organizationId, now),
        spendMember(request.requestId),
      );
      this.health.reportRecovered();
    } catch (error) {
      this.health.reportDegraded();
      throw error;
    }
  }

  async onApplicationShutdown(): Promise<void> {
    await this.client?.quit().catch(() => undefined);
  }
}
