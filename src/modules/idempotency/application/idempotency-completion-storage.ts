import { AppError } from '@/common/errors/app-error';
import { isDownstreamFault } from '@/common/errors/downstream-fault';
import {
  databaseUnavailableError,
  isPostgresUnavailable,
} from '@/common/postgres/postgres-unavailable-error';
import type { IdempotencyOperation } from './idempotency-operation';
import type {
  CompleteIdempotencyInput,
  CompletionWriteFor,
  IdempotencyRepositoryPort,
} from './idempotency-repository.port';
import type {
  MeteringEvidenceCompletion,
  StoreMeteringEvidence,
} from './idempotency-service.port';
import type {
  IdempotencyStorageLoggerPort,
  UnstoredResultReason,
} from './idempotency-storage-logger.port';
import { withSubjectStamp, withoutSubjectStamp } from './subject-stamped-body';
import type { UnstoredResultRecorderPort } from './unstored-result-recorder.port';

export function isClientError(error: unknown): boolean {
  if (!(error instanceof AppError)) return false;
  const downstreamStatus = error.downstreamStatus;
  if (
    downstreamStatus !== undefined &&
    isDownstreamFault(downstreamStatus, error.code)
  )
    return false;
  return (
    (error.httpStatus >= 400 && error.httpStatus < 500) ||
    (downstreamStatus !== undefined &&
      downstreamStatus >= 400 &&
      downstreamStatus < 500)
  );
}

export class CompletionStorageError extends Error {
  constructor(readonly publicError: AppError) {
    super(publicError.message);
  }
}

export function storageError(cause: unknown): AppError {
  // The store is Postgres: an outage answers the shared retryable 503 (#373)
  // instead of a code the client reads as a fault on our side.
  if (isPostgresUnavailable(cause)) {
    return databaseUnavailableError(
      cause,
      'Idempotency storage is unavailable',
    );
  }
  return new AppError({
    code: 'INTERNAL_ERROR',
    message: 'Idempotency storage is unavailable',
    retryable: false,
    cause,
  });
}

async function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

const COMPLETION_RETRY_BASE_MS = 25;
const COMPLETION_RETRY_MAX_MS = 250;

export interface CompletionStorageInput<T = unknown> {
  readonly organizationId: string | null;
  readonly operation: IdempotencyOperation;
  readonly actorScope: string;
  readonly idempotencyKey: string;
  readonly actorId: string;
  readonly responseStatus?: number;
  readonly scope?: 'gateway' | 'management';
  readonly storeMeteringEvidence?: StoreMeteringEvidence;
  readonly completionWrite?: CompletionWriteFor<T>;
}

/**
 * Which side of the response deadline the caller is on, plus whether a
 * completion attempt is in flight right now. Mutable on purpose: the
 * service flips `background` when a write still running at the deadline
 * has been answered `504`, and its response timer reads `attemptInFlight`
 * at the deadline to tell a running write from a loop between attempts.
 */
export interface CompletionStoragePhase {
  background: boolean;
  attemptInFlight: boolean;
  storageStarted: boolean;
}

export interface CompletionStorageRequest<T> {
  readonly input: CompletionStorageInput<T>;
  readonly requestId: string;
  readonly result: T;
  readonly responseDeadlineAt: Date;
  readonly hardDeadlineAt: Date;
  readonly phase: CompletionStoragePhase;
  /** Reads a stored body the repository returned back into T. */
  readonly decodeStored: (value: unknown) => T;
}

/**
 * Stores a returned result, retrying transient storage failures with capped
 * backoff bounded by time (ADR-0256): the response deadline while
 * foreground, the hard deadline once the caller has been answered `504`.
 * The retained result is reused for every attempt; work never re-runs.
 */
export class CompletionStorage {
  constructor(
    private readonly repository: IdempotencyRepositoryPort,
    private readonly now: () => number,
    private readonly storageLogger: IdempotencyStorageLoggerPort,
    private readonly unstoredRecorder: UnstoredResultRecorderPort,
  ) {}

  async store<T>(request: CompletionStorageRequest<T>): Promise<T> {
    const {
      input,
      requestId,
      result,
      responseDeadlineAt,
      hardDeadlineAt,
      phase,
      decodeStored,
    } = request;
    phase.storageStarted = true;
    const completion: MeteringEvidenceCompletion = phase.background
      ? 'background_completion'
      : 'foreground';
    const completeInput = this.completionInputFor(
      input,
      requestId,
      result,
      completion,
    );
    let lastError: unknown;
    let failures = 0;
    let stored: unknown;
    let committed = false;
    for (;;) {
      try {
        phase.attemptInFlight = true;
        try {
          stored = await this.repository.complete(completeInput);
          committed = true;
        } finally {
          phase.attemptInFlight = false;
        }
        break;
      } catch (error) {
        lastError = error;
        // Management-scope claims keep their single-attempt behaviour; the
        // retry policy covers required-idempotency operations (#498 scope).
        if (!isPostgresUnavailable(error) || input.scope === 'management') {
          break;
        }
        const until = phase.background ? hardDeadlineAt : responseDeadlineAt;
        const remainingMs = until.getTime() - this.now();
        if (remainingMs <= 0) {
          break;
        }
        failures += 1;
        const backoffMs = Math.min(
          COMPLETION_RETRY_BASE_MS * 2 ** (failures - 1),
          COMPLETION_RETRY_MAX_MS,
          remainingMs,
        );
        await sleep(backoffMs);
        const bound = phase.background ? hardDeadlineAt : responseDeadlineAt;
        if (this.now() >= bound.getTime()) {
          break;
        }
      }
    }
    // The record is committed before its body is decoded: a decode failure is
    // a malformed stored body, not a storage failure, so it must not mark the
    // completed record failed or report the result as unstored.
    if (committed) {
      return stored === undefined
        ? result
        : decodeStored(withoutSubjectStamp(input.operation, stored));
    }
    // A 4xx refusal thrown inside the completion transaction must propagate
    // untouched so IdempotencyService deletes the pending reservation instead
    // of marking it failed and masking it as a 500 storage outage (#2594).
    if (isClientError(lastError)) {
      throw lastError;
    }
    if (input.scope !== 'management') {
      const reason: UnstoredResultReason = phase.background
        ? 'background_retries_exhausted'
        : 'foreground_retries_exhausted';
      try {
        await this.repository.markFailed(completeInput);
        this.recordUnstored(reason, input, requestId);
      } catch {
        this.recordUnstored('mark_failed_failed', input, requestId);
      }
    }
    throw new CompletionStorageError(storageError(lastError));
  }

  private recordUnstored<T>(
    reason: UnstoredResultReason,
    input: CompletionStorageInput<T>,
    requestId: string,
  ): void {
    this.storageLogger.unstoredResult({
      reason,
      requestId,
      operation: input.operation,
    });
    this.unstoredRecorder.recordUnstoredResult(reason);
  }

  private completionInputFor<T>(
    input: CompletionStorageInput<T>,
    requestId: string,
    result: T,
    completion: MeteringEvidenceCompletion,
  ): CompleteIdempotencyInput {
    return {
      organizationId: input.organizationId,
      operation: input.operation,
      actorScope: input.actorScope,
      idempotencyKey: input.idempotencyKey,
      requestId,
      responseStatus: input.responseStatus ?? 200,
      responseBody: withSubjectStamp(input.operation, result, input.actorId),
      ...this.meteringEvidenceFor(input, result, completion),
      ...this.completionWritesFor(input, result),
    };
  }

  /**
   * The evidence rides with the result (#510, ADR-0257): snapshot it once,
   * before the retry loop, so every attempt writes the same evidence with
   * the same statement that completes the record. A snapshot failure fails
   * completion rather than storing a result with no evidence.
   */
  /**
   * The completion write is built once, before the retry loop, like the
   * metering evidence, so every completion attempt runs the same write. A
   * builder failure fails completion rather than storing a result whose
   * side record is missing.
   */
  private completionWritesFor<T>(
    input: CompletionStorageInput<T>,
    result: T,
  ): Pick<CompleteIdempotencyInput, 'inCompletionTransaction'> {
    if (input.completionWrite === undefined) return {};
    const write = input.completionWrite(result);
    return {
      inCompletionTransaction: async (
        transaction: unknown,
        requestId: string,
      ) =>
        withSubjectStamp(
          input.operation,
          await write(transaction, requestId),
          input.actorId,
        ),
    };
  }

  private meteringEvidenceFor<T>(
    input: CompletionStorageInput<T>,
    result: T,
    completion: MeteringEvidenceCompletion,
  ): Pick<CompleteIdempotencyInput, 'meteringEvidence'> {
    if (input.storeMeteringEvidence === undefined) return {};
    const evidence = input.storeMeteringEvidence(
      result,
      completion,
      new Date(this.now()),
    );
    return evidence === undefined ? {} : { meteringEvidence: evidence };
  }
}
