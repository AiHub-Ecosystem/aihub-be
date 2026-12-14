import type { UnstoredResultReason } from './idempotency-storage-logger.port';

/** Counts an Unstored result on `/metrics` (ADR-0256). */
export interface UnstoredResultRecorderPort {
  recordUnstoredResult(reason: UnstoredResultReason): void;
}

export const UNSTORED_RESULT_RECORDER = Symbol('UNSTORED_RESULT_RECORDER');
