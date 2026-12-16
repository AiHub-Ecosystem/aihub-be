import {
  OPERATION_CATALOG,
  type OperationDef,
} from '@/catalog/operations/operation-catalog';
import { isOperationId } from '@/catalog/operations/operation-id';
import {
  PUBLIC_ROUTES,
  type PublicRouteDef,
  isPublicRouteId,
} from '@/catalog/public-routes';
import { AppError, internalError } from '@/common/errors/app-error';
import { isRecord } from '@/common/is-record';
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
import type { UnstoredResultRecorderPort } from './unstored-result-recorder.port';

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

/**
 * Whether this operation's stored replay names the End-User for subject
 * erasure. The catalog owns that knowledge beside each route.
 */
function isSubjectScopedReplay(operation: string): boolean {
  if (isOperationId(operation)) {
    const def: OperationDef = OPERATION_CATALOG[operation];
    return def.subjectScopedReplay === true;
  }
  if (isPublicRouteId(operation)) {
    const route: PublicRouteDef = PUBLIC_ROUTES[operation];
    return route.subjectScopedReplay === true;
  }
  return false;
}

/**
 * The body as persisted for a subject-scoped replay: it names the End-User so
 * subject erasure can find it (docs/privacy/personal-data-inventory.md,
 * #2259). Absence stays absent; anything else must be an object.
 */
function withSubjectStamp(
  operation: IdempotencyOperation,
  body: unknown,
  actorId: string,
): unknown {
  if (!isSubjectScopedReplay(operation) || body === undefined) return body;
  if (!isRecord(body)) {
    throw internalError('Subject-scoped replay body must be an object');
  }
  return { ...body, end_user_id: actorId };
}

/**
 * The body as returned to a caller: the persisted subject stamp is not part
 * of any published response, so every return path drops it.
 */
export function withoutSubjectStamp(operation: string, body: unknown): unknown {
  if (!isSubjectScopedReplay(operation) || !isRecord(body)) return body;
  const { end_user_id: _stamp, ...published } = body;
  return published;
}

export interface CompletionStorageInput {
  readonly organizationId: string | null;
  readonly operation: IdempotencyOperation;
  readonly actorScope: string;
  readonly idempotencyKey: string;
  readonly actorId: string;
  readonly responseStatus?: number;
  readonly scope?: 'gateway' | 'management';
  readonly storeMeteringEvidence?: StoreMeteringEvidence;
  readonly completionWrite?: CompletionWriteFor;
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
  readonly input: CompletionStorageInput;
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
    for (;;) {
      try {
        phase.attemptInFlight = true;
        try {
          const replacement = await this.repository.complete(completeInput);
          return replacement === undefined
            ? result
            : decodeStored(withoutSubjectStamp(input.operation, replacement));
        } finally {
          phase.attemptInFlight = false;
        }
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

  private recordUnstored(
    reason: UnstoredResultReason,
    input: CompletionStorageInput,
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
    input: CompletionStorageInput,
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
    input: CompletionStorageInput,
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
    input: CompletionStorageInput,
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
