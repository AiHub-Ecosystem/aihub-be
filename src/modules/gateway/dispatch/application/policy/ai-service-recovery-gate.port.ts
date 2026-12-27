import type { AiServiceRecoveryPool } from '@/config/ai-service-recovery-ramp';
import type { DownstreamId } from '@/downstream/downstream.types';

export type { AiServiceRecoveryPool } from '@/config/ai-service-recovery-ramp';

export const AI_SERVICE_RECOVERY_GATE = Symbol('AI_SERVICE_RECOVERY_GATE');

export interface AiServiceRecoveryGatePermit {
  readonly pool: AiServiceRecoveryPool;
  readonly generation: number;
  readonly phase: number;
  /** False once ordinary admission has resumed; no outcome is reported for it. */
  readonly recovery: boolean;
}

export type AiServiceRecoveryGateAcquireDecision =
  | { readonly allowed: true; readonly permit: AiServiceRecoveryGatePermit }
  | { readonly allowed: false; readonly retryAfterMs: number };

export type AiServiceRecoveryGateOutcome = 'success' | 'provider_failure';

export interface AiServiceRecoveryCoordinatorSnapshot {
  readonly downstream: AiServiceRecoveryPool;
  readonly active: boolean;
  readonly phase: number;
  readonly admittedTotal: number;
  readonly ratePerSecond: number;
  readonly burst: number;
}

/**
 * Shared recovery ramp for an AI Service capacity pool. Admission is atomic
 * across every operation, tier and deployment slot that uses the pool.
 */
export interface AiServiceRecoveryGatePort {
  isEnabled(pool: DownstreamId): boolean;
  acquire(
    pool: AiServiceRecoveryPool,
  ): Promise<AiServiceRecoveryGateAcquireDecision>;
  reportOutcome(
    permit: AiServiceRecoveryGatePermit,
    outcome: AiServiceRecoveryGateOutcome,
  ): Promise<void>;
  noteBreakerOpened(pool: AiServiceRecoveryPool, token: string): Promise<void>;
  noteBreakerClosed(pool: AiServiceRecoveryPool, token: string): Promise<void>;
  readCoordinatorSnapshot(): Promise<
    readonly AiServiceRecoveryCoordinatorSnapshot[]
  >;
}
