import { randomUUID } from 'node:crypto';
import { AIHUB_ENVIRONMENT } from '@/common/request-context/aihub-environment';

import { Logger } from '@nestjs/common';

import { AppError, internalError } from '@/common/errors/app-error';
import {
  jitteredRetryAfterMs,
  outageRetryAfterMs,
} from '@/common/errors/retry-jitter';
import { shutdownStartedAt } from '@/common/http/runtime/background-work-drain';
import {
  backgroundWorkSettled,
  backgroundWorkStarted,
} from '@/common/http/runtime/background-work-tracker';
import {
  backgroundDrainMs,
  largestRequestTimeoutMs,
} from '@/common/http/runtime/shutdown-budget';
import { RedisHealthReporter } from '@/common/redis/redis-health-reporter';
import {
  CONCURRENCY_RETRY_AFTER_MS,
  type ConcurrencyDecision,
  type ConcurrencyLease,
  type ConcurrencyLimiterPort,
  type ConcurrencyRequest,
} from '@/modules/gateway/admission/application/concurrency-limiter.port';
import type { RedisGatewayClient } from '@/modules/gateway/shared/infrastructure/redis-gateway.client';

import {
  recordConcurrencyCleanupOutcome,
  setConcurrencyCleanupPending,
} from './concurrency-cleanup-metrics';

export type RedisConcurrencyClient = Pick<RedisGatewayClient, 'eval'>;

// ioredis rejects with this before writing when the socket is not writable and
// the offline queue is off (createRedisClient), so no lease can exist yet.
const COMMAND_NOT_SENT_MESSAGE =
  "Stream isn't writeable and enableOfflineQueue options is false";

function isCommandNotSent(error: unknown): boolean {
  return error instanceof Error && error.message === COMMAND_NOT_SENT_MESSAGE;
}

// ADR-0212: reclaim after this window without an acquire or renewal. Renewal
// covers the entire execution, including preparation and the background deadline.
export const CONCURRENCY_STALE_LEASE_MS = 310_000;
export const CONCURRENCY_RENEWAL_INTERVAL_MS = 30_000;
export const LEASE_REMOVAL_RETRY_MS = 1_000;
// One retry chain owns every ambiguous removal in this process. The entries
// are only keys, members and owners; the shared timer is the aggregate backlog.
export const MAX_PENDING_LEASE_REMOVALS = 1_000;
// Retry for as long as the background drain waits, keeping 15 seconds of it for
// event-loop delay. Derived, so a longer route timeout widens both together.
const LEASE_REMOVAL_SHUTDOWN_BUDGET_MS =
  backgroundDrainMs(largestRequestTimeoutMs()) - 15_000;

interface PendingLeaseRemoval {
  readonly client: RedisConcurrencyClient;
  readonly keys: readonly string[];
  readonly member: string;
  readonly owner: string;
  readonly startedAt: number;
  readonly settle: () => void;
}

// ADR-0211: namespaced execution members share the legacy age-scored zsets.
// A per-execution owner key expires with the hold; only the latest accepted
// acquire token may release it. Denial never changes the prior owner.
export const ACQUIRE_CONCURRENCY_SCRIPT = `
local server_time = redis.call('TIME')
local now_ms = tonumber(server_time[1]) * 1000 + math.floor(tonumber(server_time[2]) / 1000)
local stale_ms = tonumber(ARGV[3])
local ttl_seconds = math.ceil(stale_ms / 1000)
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', now_ms - stale_ms)
local owner = redis.call('GET', KEYS[2])
local owner_live = owner and redis.call('PTTL', KEYS[2]) > 0
local existing = redis.call('ZSCORE', KEYS[1], ARGV[2])
if existing and owner_live then
  return 0
end
if redis.call('ZCARD', KEYS[1]) >= tonumber(ARGV[1]) then
  redis.call('EXPIRE', KEYS[1], ttl_seconds)
  return 0
end
redis.call('ZADD', KEYS[1], now_ms, ARGV[2])
redis.call('SET', KEYS[2], ARGV[4], 'PX', stale_ms)
redis.call('EXPIRE', KEYS[1], ttl_seconds)
return 1
`;

export const ACQUIRE_SANDBOX_CONCURRENCY_SCRIPT = `
local server_time = redis.call('TIME')
local now_ms = tonumber(server_time[1]) * 1000 + math.floor(tonumber(server_time[2]) / 1000)
local stale_ms = tonumber(ARGV[4])
local ttl_seconds = math.ceil(stale_ms / 1000)
for i = 1, 2 do
  redis.call('ZREMRANGEBYSCORE', KEYS[i], '-inf', now_ms - stale_ms)
end
local owner = redis.call('GET', KEYS[3])
local owner_live = owner and redis.call('PTTL', KEYS[3]) > 0
local existing = redis.call('ZSCORE', KEYS[1], ARGV[3])
local sandboxExisting = redis.call('ZSCORE', KEYS[2], ARGV[3])
if owner_live and (existing or sandboxExisting) then
  return 0
end
if redis.call('ZCARD', KEYS[1]) >= tonumber(ARGV[1]) or
   redis.call('ZCARD', KEYS[2]) >= tonumber(ARGV[2]) then
  redis.call('EXPIRE', KEYS[1], ttl_seconds)
  redis.call('EXPIRE', KEYS[2], ttl_seconds)
  return 0
end
for i = 1, 2 do
  redis.call('ZADD', KEYS[i], now_ms, ARGV[3])
  redis.call('EXPIRE', KEYS[i], ttl_seconds)
end
redis.call('SET', KEYS[3], ARGV[5], 'PX', stale_ms)
return 1
`;

const RENEW_CONCURRENCY_SCRIPT = `
if redis.call('GET', KEYS[#KEYS]) ~= ARGV[2] then return 0 end
local server_time = redis.call('TIME')
local now_ms = tonumber(server_time[1]) * 1000 + math.floor(tonumber(server_time[2]) / 1000)
local stale_ms = tonumber(ARGV[3])
for i = 1, #KEYS - 1 do
  local score = redis.call('ZSCORE', KEYS[i], ARGV[1])
  if not score or tonumber(score) <= now_ms - stale_ms then return 0 end
end
for i = 1, #KEYS - 1 do
  redis.call('ZADD', KEYS[i], now_ms, ARGV[1])
  redis.call('PEXPIRE', KEYS[i], stale_ms)
end
redis.call('PEXPIRE', KEYS[#KEYS], stale_ms)
return 1
`;

const RELEASE_CONCURRENCY_SCRIPT = `
if redis.call('GET', KEYS[#KEYS]) ~= ARGV[2] then return 0 end
for i = 1, #KEYS - 1 do
  redis.call('ZREM', KEYS[i], ARGV[1])
end
redis.call('DEL', KEYS[#KEYS])
return 1
`;

interface LoggerLike {
  warn(fields: Record<string, unknown>): void;
  log(fields: Record<string, unknown>): void;
}

interface SandboxConcurrencyConfiguration {
  readonly organizationLimit: number;
  readonly environmentLimit: number;
}

export class RedisConcurrencyLimiter implements ConcurrencyLimiterPort {
  private readonly health: RedisHealthReporter;
  private stopping = false;
  private readonly pendingRemovals = new Set<PendingLeaseRemoval>();
  private removalTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    private readonly client: RedisConcurrencyClient | undefined,
    private readonly logger: LoggerLike = new Logger(
      RedisConcurrencyLimiter.name,
    ),
    private readonly random: () => number = Math.random,
    private readonly sandboxLimits: SandboxConcurrencyConfiguration = {
      organizationLimit: 1,
      environmentLimit: 10,
    },
  ) {
    this.health = new RedisHealthReporter(
      'concurrency',
      'concurrency limiter',
      logger,
      'refusing requests until it recovers',
    );
  }

  async acquire(request: ConcurrencyRequest): Promise<ConcurrencyDecision> {
    if (
      !Number.isInteger(request.maxConcurrent) ||
      request.maxConcurrent <= 0
    ) {
      return this.denied();
    }

    const client = this.client;
    if (client === undefined) {
      this.health.reportDegraded();
      throw this.unavailableError();
    }

    const sandbox = request.environment === AIHUB_ENVIRONMENT.sandbox;
    const organizationKey = `aihub:v1:inflight:${request.organizationId}`;
    const sandboxKey = 'aihub:v1:inflight:sandbox';
    const member = `permit:${JSON.stringify([request.organizationId, request.requestId, request.executionId ?? null])}`;
    const ownerKey = `aihub:v1:inflight-owner:${member}`;
    const keys = sandbox
      ? [organizationKey, sandboxKey, ownerKey]
      : [organizationKey, ownerKey];
    // Known before EVAL: a lost reply must still leave cleanup its own token.
    const owner = randomUUID();
    try {
      const result = await client.eval(
        sandbox
          ? ACQUIRE_SANDBOX_CONCURRENCY_SCRIPT
          : ACQUIRE_CONCURRENCY_SCRIPT,
        keys.length,
        ...keys,
        ...(sandbox
          ? [
              String(this.sandboxLimits.organizationLimit),
              String(this.sandboxLimits.environmentLimit),
              member,
              String(CONCURRENCY_STALE_LEASE_MS),
              owner,
            ]
          : [
              String(request.maxConcurrent),
              member,
              String(CONCURRENCY_STALE_LEASE_MS),
              owner,
            ]),
      );
      if (result === 0) {
        this.health.reportRecovered();
        return this.denied();
      }
      if (result !== 1) {
        throw internalError('Redis concurrency response is invalid');
      }

      this.health.reportRecovered();
      return {
        allowed: true,
        lease: this.remoteLease(client, keys, member, owner),
      };
    } catch (error) {
      // Only a timeout or lost reply may have added the lease. A command the
      // socket refused to write cannot have, so cleanup would retry for the
      // whole stale window with nothing to remove.
      if (!isCommandNotSent(error)) {
        this.removeLater(client, keys, member, owner);
      }
      this.health.reportDegraded(error);
      throw this.unavailableError(error);
    }
  }

  async onModuleDestroy(): Promise<void> {
    this.stopping = true;
    if (this.removalTimer !== undefined) clearTimeout(this.removalTimer);
    this.removalTimer = undefined;
    this.stopPendingRemovals('shutdown_cancelled');
  }

  private remoteLease(
    client: RedisConcurrencyClient,
    keys: readonly string[],
    member: string,
    owner: string,
  ): ConcurrencyLease {
    let releaseAttempt: Promise<void> | undefined;
    const isReleaseAttempted = (): boolean => releaseAttempt !== undefined;
    // Speaking can still be draining after module destruction.
    let renewalTimer: ReturnType<typeof setTimeout>;
    const scheduleRenewal = (): void => {
      renewalTimer = setTimeout(() => {
        void renew();
      }, CONCURRENCY_RENEWAL_INTERVAL_MS);
      renewalTimer.unref();
    };
    const renew = async (): Promise<void> => {
      if (releaseAttempt !== undefined) return;
      try {
        const result = await client.eval(
          RENEW_CONCURRENCY_SCRIPT,
          keys.length,
          ...keys,
          member,
          owner,
          CONCURRENCY_STALE_LEASE_MS,
        );
        if (result !== 0 && result !== 1) {
          throw internalError('Redis concurrency renewal response is invalid');
        }
        this.health.reportRecovered();
        if (result === 0) {
          if (!isReleaseAttempted()) {
            this.logger.warn({ event: 'concurrency_permit_lost' });
          }
          return;
        }
      } catch (error) {
        this.health.reportDegraded(error);
      }
      if (!isReleaseAttempted()) {
        scheduleRenewal();
      }
    };
    scheduleRenewal();
    return {
      release: async () => {
        clearTimeout(renewalTimer);
        releaseAttempt ??= Promise.resolve().then(async () => {
          try {
            await client.eval(
              RELEASE_CONCURRENCY_SCRIPT,
              keys.length,
              ...keys,
              member,
              owner,
            );
            this.health.reportRecovered();
            return undefined;
          } catch (error) {
            this.removeLater(client, keys, member, owner);
            this.health.reportDegraded(error);
            throw this.unavailableError(error);
          }
        });
        return releaseAttempt;
      },
    };
  }

  // One retry chain owns every ambiguous removal in this process. Each entry
  // keeps retrying until the stale window, however fast each removal fails; a
  // permit still held then is pruned on the next acquire.
  private removeLater(
    client: RedisConcurrencyClient,
    keys: readonly string[],
    member: string,
    owner: string,
  ): void {
    if (this.pendingRemovals.size >= MAX_PENDING_LEASE_REMOVALS) {
      // A full backlog means the stale window already owns this lease: every
      // entry is retried and expires no later than the oldest one.
      recordConcurrencyCleanupOutcome('backlog_full');
      return;
    }
    backgroundWorkStarted();
    let settled = false;
    const settle = () => {
      if (settled) return;
      settled = true;
      this.pendingRemovals.delete(removal);
      setConcurrencyCleanupPending(this.pendingRemovals.size);
      backgroundWorkSettled();
    };
    const removal: PendingLeaseRemoval = {
      client,
      keys,
      member,
      owner,
      startedAt: Date.now(),
      settle,
    };
    this.pendingRemovals.add(removal);
    setConcurrencyCleanupPending(this.pendingRemovals.size);
    this.scheduleRemovalRetry();
  }

  private scheduleRemovalRetry(): void {
    if (this.stopping || this.removalTimer !== undefined) return;
    // Measured from shutdown itself: a release deferred until background work
    // settles can first fail well into the drain.
    const shutdownAt = shutdownStartedAt();
    if (
      shutdownAt !== undefined &&
      Date.now() - shutdownAt >= LEASE_REMOVAL_SHUTDOWN_BUDGET_MS
    ) {
      this.stopPendingRemovals('shutdown_cancelled');
      return;
    }
    this.removalTimer = setTimeout(() => {
      this.removalTimer = undefined;
      void this.retryPendingRemovals();
    }, LEASE_REMOVAL_RETRY_MS);
    this.removalTimer.unref();
  }

  private async retryPendingRemovals(): Promise<void> {
    const now = Date.now();
    const removals = [...this.pendingRemovals];
    await Promise.all(
      removals.map(
        async ({ client, keys, member, owner, startedAt, settle }) => {
          try {
            await client.eval(
              RELEASE_CONCURRENCY_SCRIPT,
              keys.length,
              ...keys,
              member,
              owner,
            );
            this.health.reportRecovered();
            recordConcurrencyCleanupOutcome('removed');
            settle();
          } catch (error) {
            this.health.reportDegraded(error);
            if (
              now + LEASE_REMOVAL_RETRY_MS - startedAt <
              CONCURRENCY_STALE_LEASE_MS
            ) {
              recordConcurrencyCleanupOutcome('retry_failed');
              return;
            }
            recordConcurrencyCleanupOutcome('stale_window_expired');
            settle();
          }
        },
      ),
    );
    this.scheduleRemovalRetry();
  }

  private stopPendingRemovals(
    outcome: 'shutdown_cancelled' | 'stale_window_expired',
  ): void {
    for (const removal of this.pendingRemovals) {
      recordConcurrencyCleanupOutcome(outcome);
      removal.settle();
    }
  }

  private denied(): ConcurrencyDecision {
    return {
      allowed: false,
      retryAfterMs: jitteredRetryAfterMs(
        CONCURRENCY_RETRY_AFTER_MS,
        this.random,
        CONCURRENCY_RETRY_AFTER_MS,
      ),
    };
  }

  private unavailableError(cause?: unknown): AppError {
    return new AppError({
      code: 'REDIS_UNAVAILABLE',
      message: 'Grading controls are temporarily unavailable',
      retryable: true,
      retryAfterMs: outageRetryAfterMs(this.random),
      diagnostic: 'graded-concurrency-redis-unavailable',
      ...(cause === undefined ? {} : { cause }),
    });
  }
}
