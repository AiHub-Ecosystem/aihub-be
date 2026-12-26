/** A refused permit is told to wait this long, plus up to as long again. */
export const CONCURRENCY_RETRY_AFTER_MS = 500;

export interface ConcurrencyRequest {
  readonly organizationId: string;
  readonly maxConcurrent: number;
  readonly requestId: string;
  /** Distinct overlapping executions of one request; omitted for synchronous refresh. */
  readonly executionId?: string;
  readonly environment?: AihubEnvironment;
}

export interface ConcurrencyLease {
  release(): Promise<void>;
}

export type ConcurrencyDecision =
  | { readonly allowed: true; readonly lease: ConcurrencyLease }
  | { readonly allowed: false; readonly retryAfterMs: number };

export interface ConcurrencyLimiterPort {
  acquire(request: ConcurrencyRequest): Promise<ConcurrencyDecision>;
}

export const CONCURRENCY_LIMITER = Symbol('CONCURRENCY_LIMITER');
import type { AihubEnvironment } from '@/common/request-context/aihub-environment';
