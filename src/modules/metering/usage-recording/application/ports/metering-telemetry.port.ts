import type { OperationId } from '@/catalog/operations/operation-id';

export interface AiServiceDispatchAttempt {
  readonly operation: OperationId;
  readonly outcome: 'success' | 'downstream_error';
  readonly downstreamMs: number;
}

export type MeteringWriteOutcome = 'success' | 'timeout' | 'error';

export interface MeteringTelemetryPort {
  recordWorkerDispatch(attempt: AiServiceDispatchAttempt): void;
  writeDurationSeconds(outcome: MeteringWriteOutcome, seconds: number): void;
  writeFailed(reason: Exclude<MeteringWriteOutcome, 'success'>): void;
  /** One billed response that was never fully sent (ADR-0258, #406). */
  recordBilledUndelivered(operation: OperationId): void;
  /** The Undelivered response insert failed; the request counts as delivered. */
  recordUndeliveredWriteFailed(operation: OperationId): void;
}

export const METERING_TELEMETRY = Symbol('METERING_TELEMETRY');
