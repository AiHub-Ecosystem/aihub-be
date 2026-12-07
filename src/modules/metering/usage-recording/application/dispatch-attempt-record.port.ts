import type { OperationId } from '@/catalog/operations/operation-id';
export type DispatchAttemptOutcome =
  | 'response_received'
  | 'not_dispatched'
  | 'outcome_unknown';

export type DispatchAttemptEnvironment = 'production' | 'sandbox';

export interface DispatchAttemptStart {
  readonly requestId: string;
  readonly organizationId: string;
  readonly operation: OperationId;
  readonly environment: DispatchAttemptEnvironment;
  readonly operationTimeoutMs: number;
}

export interface DispatchAttemptRecordPort {
  beginAttempt(input: DispatchAttemptStart): Promise<string>;
  recordOutcome(
    organizationId: string,
    attemptId: string,
    outcome: DispatchAttemptOutcome,
  ): Promise<void>;
}

export interface DispatchAttemptDrainPort {
  getPotentiallySendingCount(
    operation: OperationId,
    environment: DispatchAttemptEnvironment,
  ): Promise<number>;
}

export const DISPATCH_ATTEMPT_RECORD = Symbol('DISPATCH_ATTEMPT_RECORD');
