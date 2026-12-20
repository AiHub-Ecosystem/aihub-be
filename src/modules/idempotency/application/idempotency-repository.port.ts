import type { IdempotencyOperation } from './idempotency-operation';

export interface ReserveIdempotencyInput {
  /** Null for an Account Idempotency Scope, which names no Organization. */
  readonly organizationId: string | null;
  readonly operation: IdempotencyOperation;
  readonly actorScope?: string;
  /** Gateway request owner; the erasure drain reads it back by subject. */
  readonly endUserId?: string;
  readonly idempotencyKey: string;
  readonly fingerprintHex: string;
  readonly requestId: string;
  readonly expiresAt: Date;
}

export type IdempotencyReservation =
  | { readonly kind: 'claimed'; readonly requestId: string }
  | {
      readonly kind: 'replay';
      readonly responseStatus: number;
      readonly responseBody: unknown;
    }
  | { readonly kind: 'conflict'; readonly reason: 'fingerprint' | 'pending' };

export interface CompleteIdempotencyInput {
  /** Null for an Account Idempotency Scope, which names no Organization. */
  readonly organizationId: string | null;
  readonly operation: IdempotencyOperation;
  readonly actorScope?: string;
  readonly idempotencyKey: string;
  readonly requestId: string;
  readonly responseStatus: number;
  readonly responseBody: unknown;
  /** Metering evidence stored with the result in the same statement (#510). */
  readonly meteringEvidence?: unknown;
  /**
   * A feature-owned write (#2411) run inside this completion's transaction,
   * or the whole completion rolls back. The repository passes its
   * transaction client opaquely; the feature owns what it writes with it.
   */
  readonly inCompletionTransaction?: CompletionWrite;
}

/**
 * A feature write inside the completion transaction. A non-undefined return
 * replaces the stored response body, so the first response equals every
 * replay; `undefined` keeps the body already stored. The second argument is
 * the completing reservation's request ID: it is fresh whenever the record
 * was reclaimed after expiry, so a side record's identity can include it.
 */
export type CompletionWrite = (
  transaction: unknown,
  requestId: string,
) => Promise<unknown>;

/** Builds a completion write from the typed result being stored. */
export type CompletionWriteFor<T = unknown> = (result: T) => CompletionWrite;

export interface IdempotencyAttemptInput {
  /** Null for an Account Idempotency Scope, which names no Organization. */
  readonly organizationId: string | null;
  readonly operation: IdempotencyOperation;
  readonly actorScope?: string;
  readonly idempotencyKey: string;
  readonly requestId: string;
}

export interface HasCompletedIdempotencyMatchInput {
  readonly organizationId: string | null;
  readonly operation: IdempotencyOperation;
  readonly actorScope?: string;
  readonly idempotencyKey: string;
  readonly fingerprintHex: string;
}

export interface CompletedIdempotencyReplay {
  readonly responseStatus: number;
  readonly responseBody: unknown;
}

export interface IdempotencyRepositoryPort {
  findCompletedMatch?(
    input: HasCompletedIdempotencyMatchInput,
  ): Promise<CompletedIdempotencyReplay | undefined>;
  reserve(input: ReserveIdempotencyInput): Promise<IdempotencyReservation>;
  complete(input: CompleteIdempotencyInput): Promise<unknown>;
  markFailed(input: IdempotencyAttemptInput): Promise<void>;
  delete(input: IdempotencyAttemptInput): Promise<void>;
  cleanupExpired(cutoff?: Date, batchSize?: number): Promise<number>;
}

export const IDEMPOTENCY_REPOSITORY = Symbol('IDEMPOTENCY_REPOSITORY');
