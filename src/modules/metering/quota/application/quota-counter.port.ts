export interface QuotaCounterRequest {
  readonly organizationId: string;
  readonly occurredAt?: Date;
}

export interface QuotaCounterSpendRequest extends QuotaCounterRequest {
  readonly requestId: string;
}

export type QuotaIncrementResult = 'counted' | 'already';

export interface QuotaCounterOverwriteRequest {
  readonly organizationId: string;
  readonly month: string;
  readonly count: number;
}

export interface QuotaCounterReadRequest {
  readonly organizationId: string;
  readonly month: string;
}

/**
 * `null` is a missing key, which is not zero usage; a plain counter read that
 * wants zero keeps its own default.
 */
export interface QuotaCounterRestorePort {
  readNullable(request: QuotaCounterReadRequest): Promise<number | null>;
  /**
   * Compare-and-set in the store: raises a missing or lower counter and keeps
   * a higher one, so a concurrent increment is never lowered (ADR-0265).
   */
  raiseOnly(
    request: QuotaCounterOverwriteRequest,
  ): Promise<'raised' | 'preserved'>;
}

export interface QuotaCounterOverwritePort {
  read(request: QuotaCounterReadRequest): Promise<number>;
  overwrite(request: QuotaCounterOverwriteRequest): Promise<void>;
}

export interface QuotaCounterPort {
  read(request: QuotaCounterRequest): Promise<number>;
  increment(request: QuotaCounterSpendRequest): Promise<QuotaIncrementResult>;
  release(request: QuotaCounterSpendRequest): Promise<void>;
}

export const QUOTA_COUNTER = Symbol('QUOTA_COUNTER');
export const QUOTA_COUNTER_OVERWRITE = Symbol('QUOTA_COUNTER_OVERWRITE');
export const QUOTA_COUNTER_SEED = Symbol('QUOTA_COUNTER_SEED');

/** Rebuilds a monthly quota counter Redis lost, from durable usage (#371). */
export interface QuotaCounterSeedPort {
  seed(organizationId: string, now: Date): Promise<void>;
}
