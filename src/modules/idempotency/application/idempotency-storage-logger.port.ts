export type UnstoredResultReason =
  | 'foreground_retries_exhausted'
  | 'background_retries_exhausted'
  | 'mark_failed_failed';

/**
 * Reports a result that completion storage gave up on (ADR-0256). The input
 * deliberately carries no idempotency key and no result body.
 */
export interface IdempotencyStorageLoggerPort {
  unstoredResult(input: {
    readonly reason: UnstoredResultReason;
    readonly requestId: string;
    readonly operation: string;
  }): void;
}

export const IDEMPOTENCY_STORAGE_LOGGER = Symbol('IDEMPOTENCY_STORAGE_LOGGER');
