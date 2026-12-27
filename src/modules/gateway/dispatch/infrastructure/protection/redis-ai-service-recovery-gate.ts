import type { OnModuleDestroy } from '@nestjs/common';

import { OPERATION_CATALOG } from '@/catalog/operations/operation-catalog';
import { OPERATION_IDS } from '@/catalog/operations/operation-id';
import { recordRedisUnavailable } from '@/common/observability/metrics/redis-unavailable-metric';
import {
  REDIS_NO_REPLAY_OPTIONS,
  createRedisClient,
} from '@/common/redis/create-redis-client';
import {
  AI_SERVICE_RECOVERY_POOLS,
  type AiServiceRecoveryPhase,
  type AiServiceRecoveryPhases,
  type AiServiceRecoveryPool,
} from '@/config/ai-service-recovery-ramp';
import type { DownstreamId } from '@/downstream/downstream.types';
import type {
  AiServiceRecoveryCoordinatorSnapshot,
  AiServiceRecoveryGateAcquireDecision,
  AiServiceRecoveryGateOutcome,
  AiServiceRecoveryGatePermit,
  AiServiceRecoveryGatePort,
} from '@/modules/gateway/dispatch/application/policy/ai-service-recovery-gate.port';
import { recordBreakerRecoveryAdmission } from './breaker-recovery-metrics';
import { RESET_TIMEOUT_MS } from './downstream-circuit-breakers';
import {
  AI_SERVICE_RECOVERY_ACQUIRE_SCRIPT,
  AI_SERVICE_RECOVERY_BREAKER_CLOSED_SCRIPT,
  AI_SERVICE_RECOVERY_BREAKER_OPENED_SCRIPT,
  AI_SERVICE_RECOVERY_OUTCOME_SCRIPT,
  AI_SERVICE_RECOVERY_SNAPSHOT_SCRIPT,
} from './redis-ai-service-recovery-scripts';

// Same host and round trip as the shared email limiter: a shorter timeout would
// refuse every dispatch whenever Redis takes its usual ~100 ms.
const REDIS_COMMAND_TIMEOUT_MS = 500;
const RETRY_WHEN_UNAVAILABLE_MS = 5_000;

export const AI_SERVICE_RECOVERY_KEY_PREFIX = 'aihub:breaker-recovery:';
export const AI_SERVICE_RECOVERY_KEY_PATTERN = `${AI_SERVICE_RECOVERY_KEY_PREFIX}*`;

// A breaker hold outlives one reset timeout plus the longest operation a
// request admitted before the breaker opened can still be running.
const LONGEST_OPERATION_DEADLINE_MS = Math.max(
  ...OPERATION_IDS.map((operation) => OPERATION_CATALOG[operation].timeoutMs),
);
export const RECOVERY_OPEN_TOKEN_TTL_MS =
  RESET_TIMEOUT_MS + LONGEST_OPERATION_DEADLINE_MS;

export interface AiServiceRecoveryRedisClient {
  eval(
    script: string,
    numberOfKeys: number,
    ...args: string[]
  ): Promise<unknown>;
  on(event: string, listener: (...args: unknown[]) => void): unknown;
  disconnect(): void;
}

function isInteger(value: unknown, minimum = 0): value is number {
  return (
    typeof value === 'number' && Number.isSafeInteger(value) && value >= minimum
  );
}

export class RedisAiServiceRecoveryGate
  implements AiServiceRecoveryGatePort, OnModuleDestroy
{
  private readonly redis: AiServiceRecoveryRedisClient | undefined;
  private readonly freshPools = new Set<AiServiceRecoveryPool>();

  constructor(
    redisUrl: string,
    private readonly phases: AiServiceRecoveryPhases | undefined,
    redisClient?: AiServiceRecoveryRedisClient,
  ) {
    if (redisClient !== undefined) {
      redisClient.on('error', () => undefined);
      this.redis = redisClient;
    } else if (
      phases !== undefined &&
      Object.keys(phases).length > 0 &&
      redisUrl.trim().length > 0
    ) {
      // Eager connect: with lazyConnect the first command races the socket
      // and fails while Redis is healthy, refusing the first dispatch.
      this.redis = createRedisClient(redisUrl, {
        commandTimeoutMs: REDIS_COMMAND_TIMEOUT_MS,
        ...REDIS_NO_REPLAY_OPTIONS,
      });
    }
  }

  isEnabled(pool: DownstreamId): boolean {
    return this.phases?.[pool] !== undefined;
  }

  async acquire(
    pool: AiServiceRecoveryPool,
  ): Promise<AiServiceRecoveryGateAcquireDecision> {
    const phases = this.phases?.[pool];
    const client = this.redis;
    if (phases === undefined) {
      return {
        allowed: true,
        permit: { pool, generation: 0, phase: 0, recovery: false },
      };
    }
    if (client === undefined) return this.unavailable();

    const fresh = !this.freshPools.has(pool);
    if (fresh) this.freshPools.add(pool);
    try {
      const result: unknown = await client.eval(
        AI_SERVICE_RECOVERY_ACQUIRE_SCRIPT,
        1,
        this.stateKey(pool),
        fresh ? '1' : '0',
        String(phases.length),
        ...phases.map((phase) => String(phase.ratePerSecond)),
        ...phases.map((phase) => String(phase.burst)),
        ...phases.map((phase) => String(phase.minObservationMs)),
      );
      const values: unknown[] = Array.isArray(result) ? result : [];
      const [allowed, retryAfterMs, generation, phase] = values;
      if (
        (allowed === 0 || allowed === 1) &&
        isInteger(retryAfterMs) &&
        isInteger(generation) &&
        isInteger(phase) &&
        phase <= phases.length
      ) {
        if (allowed === 0) {
          return {
            allowed: false,
            retryAfterMs: Math.max(1, retryAfterMs),
          };
        }
        const recovery = phase < phases.length;
        if (recovery) recordBreakerRecoveryAdmission(pool);
        return {
          allowed: true,
          permit: {
            pool,
            generation,
            phase,
            recovery,
          },
        };
      }
    } catch {
      if (fresh) this.freshPools.delete(pool);
      return this.unavailable();
    }
    if (fresh) this.freshPools.delete(pool);
    return this.unavailable();
  }

  async reportOutcome(
    permit: AiServiceRecoveryGatePermit,
    outcome: AiServiceRecoveryGateOutcome,
  ): Promise<void> {
    if (!permit.recovery) return;
    const phases = this.phases?.[permit.pool];
    const client = this.redis;
    if (phases === undefined || client === undefined) return;
    try {
      await client.eval(
        AI_SERVICE_RECOVERY_OUTCOME_SCRIPT,
        1,
        this.stateKey(permit.pool),
        outcome,
        String(permit.generation),
        String(permit.phase),
        String(phases.length),
      );
    } catch {
      recordRedisUnavailable('breaker_recovery');
      // A lost provider-failure publish may leave the shared state steady;
      // this process's next acquire must restart the lowest phase instead.
      if (outcome === 'provider_failure') this.freshPools.delete(permit.pool);
    }
  }

  async noteBreakerOpened(
    pool: AiServiceRecoveryPool,
    token: string,
  ): Promise<void> {
    const client = this.redis;
    if (!this.isEnabled(pool) || client === undefined) return;
    try {
      await client.eval(
        AI_SERVICE_RECOVERY_BREAKER_OPENED_SCRIPT,
        1,
        this.stateKey(pool),
        token,
        String(RECOVERY_OPEN_TOKEN_TTL_MS),
      );
    } catch {
      recordRedisUnavailable('breaker_recovery');
      // The shared state may still say steady; restart the lowest phase on
      // this process's next acquire rather than admitting unpaced traffic.
      this.freshPools.delete(pool);
    }
  }

  async noteBreakerClosed(
    pool: AiServiceRecoveryPool,
    token: string,
  ): Promise<void> {
    const client = this.redis;
    if (!this.isEnabled(pool) || client === undefined) return;
    try {
      await client.eval(
        AI_SERVICE_RECOVERY_BREAKER_CLOSED_SCRIPT,
        1,
        this.stateKey(pool),
        token,
      );
    } catch {
      recordRedisUnavailable('breaker_recovery');
    }
  }

  async readCoordinatorSnapshot(): Promise<
    readonly AiServiceRecoveryCoordinatorSnapshot[]
  > {
    const client = this.redis;
    if (client === undefined || this.phases === undefined) return [];
    const pools = AI_SERVICE_RECOVERY_POOLS.filter(
      (pool) => this.phases?.[pool] !== undefined,
    );
    if (pools.length === 0) return [];
    try {
      const result: unknown = await client.eval(
        AI_SERVICE_RECOVERY_SNAPSHOT_SCRIPT,
        pools.length,
        ...pools.map((pool) => this.stateKey(pool)),
      );
      if (!Array.isArray(result) || result.length !== pools.length * 2) {
        recordRedisUnavailable('breaker_recovery');
        return [];
      }
      const snapshots: AiServiceRecoveryCoordinatorSnapshot[] = [];
      for (let index = 0; index < pools.length; index += 1) {
        const pool = pools[index];
        if (pool === undefined) {
          recordRedisUnavailable('breaker_recovery');
          return [];
        }
        const snapshot = this.snapshotForPool(
          pool,
          this.phases[pool] ?? [],
          result[index * 2],
          result[index * 2 + 1],
        );
        if (snapshot === undefined) {
          recordRedisUnavailable('breaker_recovery');
          return [];
        }
        snapshots.push(snapshot);
      }
      return snapshots;
    } catch {
      recordRedisUnavailable('breaker_recovery');
      return [];
    }
  }

  onModuleDestroy(): void {
    this.redis?.disconnect();
  }

  private snapshotForPool(
    pool: AiServiceRecoveryPool,
    phases: readonly AiServiceRecoveryPhase[],
    rawPhase: unknown,
    rawAdmitted: unknown,
  ): AiServiceRecoveryCoordinatorSnapshot | undefined {
    const rawPhaseAbsent = rawPhase === '';
    const rawAdmittedAbsent = rawAdmitted === '';
    if (
      typeof rawPhase !== 'string' ||
      typeof rawAdmitted !== 'string' ||
      rawPhaseAbsent !== rawAdmittedAbsent
    ) {
      return undefined;
    }
    if (rawPhaseAbsent) {
      return {
        downstream: pool,
        active: false,
        phase: 0,
        admittedTotal: 0,
        ratePerSecond: 0,
        burst: 0,
      };
    }
    const phase = Number(rawPhase);
    const admittedTotal = Number(rawAdmitted);
    if (
      !Number.isSafeInteger(phase) ||
      phase < 0 ||
      !Number.isSafeInteger(admittedTotal) ||
      admittedTotal < 0
    ) {
      return undefined;
    }
    const activePhase = phase < phases.length ? phases[phase] : undefined;
    return {
      downstream: pool,
      active: activePhase !== undefined,
      phase,
      admittedTotal,
      ratePerSecond: activePhase?.ratePerSecond ?? 0,
      burst: activePhase?.burst ?? 0,
    };
  }

  private stateKey(pool: AiServiceRecoveryPool): string {
    return `${AI_SERVICE_RECOVERY_KEY_PREFIX}{${pool}}:state`;
  }

  private unavailable(): AiServiceRecoveryGateAcquireDecision {
    recordRedisUnavailable('breaker_recovery');
    return { allowed: false, retryAfterMs: RETRY_WHEN_UNAVAILABLE_MS };
  }
}
