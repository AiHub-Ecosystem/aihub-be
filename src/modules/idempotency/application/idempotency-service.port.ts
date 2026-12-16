import type { AppError } from '@/common/errors/app-error';
import type { IdempotencyEnvironment } from './idempotency-fingerprint';
import type { IdempotencyOperation } from './idempotency-operation';
import type { CompletedIdempotencyReplay } from './idempotency-repository.port';

type IdempotencyScopeFields =
  | {
      readonly scope?: 'gateway';
      readonly environment: IdempotencyEnvironment;
    }
  | {
      readonly scope: 'management';
      readonly environment?: never;
    };

export type IdempotencyExecutionInput = IdempotencyScopeFields & {
  /** Null for an Account Idempotency Scope, which names no Organization. */
  readonly organizationId: string | null;
  readonly operation: IdempotencyOperation;
  readonly idempotencyKey?: string;
  readonly actorId: string;
  readonly requestBody: unknown;
  readonly requestId: string;
  readonly timeoutMs: number;
  readonly responseStatus?: number;
  readonly beforeReplay?: () => Promise<void>;
  readonly beforeDuplicate?: () => Promise<void>;
  readonly signal: AbortSignal;
  readonly deadlineAt: Date;
  readonly backgroundLifecycle?: IdempotencyBackgroundLifecycle;
  /**
   * Snapshots the Metering evidence stored with the result (#510, ADR-0257).
   * Called at completion with the result being stored; its return value is
   * written to the same row by the same statement that completes the
   * record. Absent for operations that store no metered result.
   */
  readonly storeMeteringEvidence?: StoreMeteringEvidence;
  /**
   * Builds the write of a side record in the same transaction as the
   * idempotency completion (#2411). Called once, at completion, with the
   * result being stored; `undefined` means no side record.
   */
  readonly completionWrite?: (
    result: unknown,
  ) => (transaction: unknown) => Promise<unknown>;
};

export type MeteringEvidenceCompletion = 'foreground' | 'background_completion';

export type StoreMeteringEvidence = (
  result: unknown,
  completion: MeteringEvidenceCompletion,
  completedAt: Date,
) => unknown;

export type CompletedReplayLookupInput = IdempotencyScopeFields & {
  readonly organizationId: string | null;
  readonly operation: IdempotencyOperation;
  readonly actorId: string;
  readonly idempotencyKey: string;
  readonly requestBody: unknown;
};

export interface IdempotencyBackgroundLifecycle {
  started(): void;
  settled(): void | Promise<void>;
  /**
   * The work that outlived its response finished and its result is stored, so
   * a replay will now deliver it. Called at most once and awaited before
   * `settled`, so a shutdown drain also waits for what it does.
   */
  completed?(): void | Promise<void>;
  /**
   * The work outlived its response and produced a result, but storing that
   * result failed for good (ADR-0256). Called at most once, before
   * `settled`, with the error the foreground caller would have received.
   * The result stays unstored and unbillable; the hook only records that
   * the provider ran.
   */
  failed?(error: AppError): void | Promise<void>;
}

export interface IdempotencyWorkContext {
  readonly signal: AbortSignal;
  readonly deadlineAt: Date;
}

export interface IdempotencyExecution<T> {
  readonly result: T;
  readonly replay: boolean;
}

export type IdempotencyWork<T> = (
  context: IdempotencyWorkContext,
) => Promise<T>;

export type IdempotencyReplayDecoder<T> = (value: unknown) => T;

export interface IdempotencyServicePort {
  findCompletedReplay?(
    input: CompletedReplayLookupInput,
  ): Promise<CompletedIdempotencyReplay | undefined>;
  execute<T>(
    input: IdempotencyExecutionInput,
    work: IdempotencyWork<T>,
    decodeReplay: IdempotencyReplayDecoder<T>,
  ): Promise<IdempotencyExecution<T>>;
}

export const IDEMPOTENCY_SERVICE = Symbol('IDEMPOTENCY_SERVICE');
