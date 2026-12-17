import {
  AppError,
  internalError,
  timeoutError,
} from '@/common/errors/app-error';
import { isDownstreamFault } from '@/common/errors/downstream-fault';
import { jitteredRetryAfterMs } from '@/common/errors/retry-jitter';
import { backgroundHardDeadlineMs } from '@/common/http/runtime/shutdown-budget';
import {
  CompletionStorage,
  CompletionStorageError,
  storageError,
} from './idempotency-completion-storage';
import {
  type IdempotencyEnvironment,
  type IdempotencyFingerprintInput,
  createIdempotencyFingerprint,
} from './idempotency-fingerprint';
import { idempotencyMode } from './idempotency-operation';
import type {
  CompletedIdempotencyReplay,
  IdempotencyAttemptInput,
  IdempotencyRepositoryPort,
} from './idempotency-repository.port';
import type {
  CompletedReplayLookupInput,
  IdempotencyExecution,
  IdempotencyExecutionInput,
  IdempotencyReplayDecoder,
  IdempotencyServicePort,
  IdempotencyWork,
  IdempotencyWorkContext,
} from './idempotency-service.port';
import type { IdempotencyStorageLoggerPort } from './idempotency-storage-logger.port';
import {
  withoutSubjectStamp,
  withoutSubjectStampReplay,
} from './subject-stamped-body';
import type { UnstoredResultRecorderPort } from './unstored-result-recorder.port';

type KeyedIdempotencyExecutionInput<T> = IdempotencyExecutionInput<T> & {
  readonly idempotencyKey: string;
  readonly actorScope: string;
};

/** The fields a background finish or failure reads; the result type is irrelevant. */
type AnyKeyedExecutionInput = KeyedIdempotencyExecutionInput<never>;

export const IDEMPOTENCY_RETENTION_MS = 24 * 60 * 60 * 1_000;

class ResponseDeadlineReached extends Error {}
class HardDeadlineReached extends Error {}

function isOptionalIdempotency(
  mode: ReturnType<typeof idempotencyMode>,
): boolean {
  return mode === 'optional';
}

/** How long a caller whose identical request is still running should wait. */
export const IN_FLIGHT_RETRY_AFTER_MS = 2_000;

/**
 * A different body under the key will never succeed. An identical request
 * still running will replay once it completes, so that caller is told to retry
 * the same key, with jitter so callers refused together do not return together.
 */
function conflictError(
  reason: 'fingerprint' | 'pending',
  random: () => number,
): AppError {
  return new AppError({
    code: 'IDEMPOTENCY_CONFLICT',
    message:
      'The idempotency key is already used for a different or pending request',
    ...(reason === 'pending'
      ? {
          retryable: true,
          retryAfterMs: jitteredRetryAfterMs(IN_FLIGHT_RETRY_AFTER_MS, random),
        }
      : { retryable: false }),
  });
}

function missingKeyError(): AppError {
  return new AppError({
    code: 'INVALID_REQUEST',
    message: 'Idempotency-Key is required for this operation',
    retryable: false,
  });
}

function malformedReplayError(cause: unknown): AppError {
  return new AppError({
    code: 'INTERNAL_ERROR',
    message: 'Stored idempotency response is invalid',
    retryable: false,
    cause,
  });
}

function isClientError(error: unknown): boolean {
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

function clearTimer(timer: ReturnType<typeof setTimeout> | undefined): void {
  if (timer !== undefined) clearTimeout(timer);
}

const NOOP_STORAGE_LOGGER: IdempotencyStorageLoggerPort = {
  unstoredResult: () => undefined,
};

const NOOP_UNSTORED_RECORDER: UnstoredResultRecorderPort = {
  recordUnstoredResult: () => undefined,
};

export class IdempotencyService implements IdempotencyServicePort {
  private readonly completionStorage: CompletionStorage;

  constructor(
    private readonly repository: IdempotencyRepositoryPort,
    private readonly now: () => number = Date.now,
    private readonly random: () => number = Math.random,
    storageLogger: IdempotencyStorageLoggerPort = NOOP_STORAGE_LOGGER,
    unstoredRecorder: UnstoredResultRecorderPort = NOOP_UNSTORED_RECORDER,
  ) {
    this.completionStorage = new CompletionStorage(
      repository,
      this.now,
      storageLogger,
      unstoredRecorder,
    );
  }

  async findCompletedReplay(
    input: CompletedReplayLookupInput,
  ): Promise<CompletedIdempotencyReplay | undefined> {
    if (
      this.repository.findCompletedMatch === undefined ||
      idempotencyMode(input.operation) === 'none'
    ) {
      return undefined;
    }

    try {
      const completed = await this.repository.findCompletedMatch({
        organizationId: input.organizationId,
        operation: input.operation,
        actorScope: actorScope(input),
        idempotencyKey: input.idempotencyKey,
        fingerprintHex: createIdempotencyFingerprint({
          organizationId: input.organizationId,
          operation: input.operation,
          environment: fingerprintEnvironment(input),
          actorId: input.actorId,
          requestBody: input.requestBody,
        }),
      });
      return completed && withoutSubjectStampReplay(input.operation, completed);
    } catch (error) {
      throw storageError(error);
    }
  }

  async execute<T>(
    input: IdempotencyExecutionInput<T>,
    work: IdempotencyWork<T>,
    decodeReplay: IdempotencyReplayDecoder<T>,
  ): Promise<IdempotencyExecution<T>> {
    const mode = idempotencyMode(input.operation);
    if (
      mode === 'none' ||
      (isOptionalIdempotency(mode) && input.idempotencyKey === undefined)
    ) {
      return {
        result: await work({
          signal: input.signal,
          deadlineAt: input.deadlineAt,
        }),
        replay: false,
      };
    }
    if (input.idempotencyKey === undefined) {
      throw missingKeyError();
    }

    const keyedInput: KeyedIdempotencyExecutionInput<T> = {
      ...input,
      idempotencyKey: input.idempotencyKey,
      actorScope: actorScope(input),
    };
    const fingerprintInput: IdempotencyFingerprintInput = {
      organizationId: keyedInput.organizationId,
      operation: keyedInput.operation,
      environment: fingerprintEnvironment(input),
      actorId: keyedInput.actorId,
      requestBody: keyedInput.requestBody,
    };
    const reservation = await this.reserve({
      organizationId: keyedInput.organizationId,
      operation: keyedInput.operation,
      actorScope: keyedInput.actorScope,
      idempotencyKey: keyedInput.idempotencyKey,
      fingerprintHex: createIdempotencyFingerprint(fingerprintInput),
      requestId: keyedInput.requestId,
      expiresAt: new Date(this.now() + IDEMPOTENCY_RETENTION_MS),
    });

    if (reservation.kind === 'conflict') {
      await input.beforeDuplicate?.();
      throw conflictError(reservation.reason, this.random);
    }

    if (reservation.kind === 'replay') {
      await input.beforeReplay?.();
      await input.beforeDuplicate?.();
      if (
        reservation.responseStatus < 200 ||
        reservation.responseStatus >= 300
      ) {
        throw malformedReplayError(
          internalError('stored idempotency response status is not successful'),
        );
      }

      try {
        return {
          result: decodeReplay(
            withoutSubjectStamp(input.operation, reservation.responseBody),
          ),
          replay: true,
        };
      } catch (error) {
        throw malformedReplayError(error);
      }
    }

    return this.executeClaimed(
      keyedInput,
      reservation.requestId,
      work,
      decodeReplay,
    );
  }

  private async reserve(
    input: Parameters<IdempotencyRepositoryPort['reserve']>[0],
  ) {
    try {
      return await this.repository.reserve(input);
    } catch (error) {
      throw storageError(error);
    }
  }

  private async executeClaimed<T>(
    input: KeyedIdempotencyExecutionInput<T>,
    requestId: string,
    work: IdempotencyWork<T>,
    decodeReplay: IdempotencyReplayDecoder<T>,
  ): Promise<IdempotencyExecution<T>> {
    const remainingResponseMs = input.deadlineAt.getTime() - this.now();
    if (remainingResponseMs <= 0) {
      await this.releaseAfterFailure(
        input,
        requestId,
        new ResponseDeadlineReached(),
      );
      throw timeoutError();
    }
    // The hard deadline is the shared background policy: one response timeout
    // past the response deadline, which the shutdown drain covers plus slack
    // (shutdown-budget.ts, #1660).
    const hardTimeoutMs = backgroundHardDeadlineMs(input.timeoutMs);
    const hardDeadlineAt = new Date(this.now() + hardTimeoutMs);
    const controller = new AbortController();
    let rejectHardDeadline: ((error: unknown) => void) | undefined;
    const hardDeadline = new Promise<never>((_, reject) => {
      rejectHardDeadline = reject;
    });
    // Completion storage bounds itself by hardDeadlineAt, so the timer may
    // reject with no racer left; keep that rejection handled.
    hardDeadline.catch(() => undefined);
    const hardTimer = setTimeout(() => {
      controller.abort(
        new DOMException('AIHUB work deadline exceeded', 'TimeoutError'),
      );
      rejectHardDeadline?.(new HardDeadlineReached());
    }, hardTimeoutMs);
    const workContext: IdempotencyWorkContext = {
      signal: controller.signal,
      deadlineAt: hardDeadlineAt,
    };
    const workPromise = Promise.resolve().then(async () => work(workContext));
    let responseTimer: ReturnType<typeof setTimeout> | undefined;
    let background = false;
    const phase = {
      background: false,
      attemptInFlight: false,
      storageStarted: false,
    };

    try {
      const responseDeadline = new Promise<never>((_, reject) => {
        responseTimer = setTimeout(() => {
          // Once storage starts, only a write still running at the deadline
          // moves to the background. A loop between attempts exhausts in
          // the foreground and answers the storage error instead (#498).
          if (!phase.storageStarted || phase.attemptInFlight) {
            reject(new ResponseDeadlineReached());
          }
        }, remainingResponseMs);
      });
      const result = await Promise.race([workPromise, responseDeadline]);
      const stored = this.completionStorage.store({
        input,
        requestId,
        result,
        responseDeadlineAt: input.deadlineAt,
        hardDeadlineAt,
        phase,
        decodeStored: decodeReplay,
      });
      const storedOutcome = stored.then(
        () => ({ kind: 'stored' }) as const,
        (error: unknown) => ({ kind: 'failed', error }) as const,
      );
      try {
        const outcome = await Promise.race([storedOutcome, responseDeadline]);
        if (outcome.kind === 'failed') {
          throw outcome.error;
        }
      } catch (error) {
        if (!(error instanceof ResponseDeadlineReached)) {
          throw error;
        }
        phase.background = true;
        background = true;
        input.backgroundLifecycle?.started();
        void this.finishStorageInBackground(
          input,
          stored,
          controller,
          hardTimer,
        );
        throw timeoutError();
      }
      clearTimer(responseTimer);
      clearTimer(hardTimer);
      return { result: await stored, replay: false };
    } catch (error) {
      if (phase.background) {
        throw error;
      }
      if (error instanceof ResponseDeadlineReached) {
        background = true;
        input.backgroundLifecycle?.started();
        void this.finishInBackground(
          input,
          requestId,
          workPromise,
          hardDeadline,
          hardDeadlineAt,
          controller,
          hardTimer,
          decodeReplay,
        );
        throw timeoutError();
      }

      clearTimer(responseTimer);
      clearTimer(hardTimer);
      controller.abort();
      if (error instanceof CompletionStorageError) {
        throw error.publicError;
      }
      await this.releaseAfterFailure(input, requestId, error);
      throw error;
    } finally {
      clearTimer(responseTimer);
      if (!background) {
        clearTimer(hardTimer);
      }
    }
  }

  private async finishInBackground<T>(
    input: KeyedIdempotencyExecutionInput<T>,
    requestId: string,
    workPromise: Promise<T>,
    hardDeadline: Promise<never>,
    hardDeadlineAt: Date,
    controller: AbortController,
    hardTimer: ReturnType<typeof setTimeout>,
    decodeReplay: IdempotencyReplayDecoder<T>,
  ): Promise<void> {
    let succeeded = false;
    let storageError: CompletionStorageError | undefined;
    try {
      const result = await Promise.race([workPromise, hardDeadline]);
      await this.completionStorage.store({
        input,
        requestId,
        result,
        responseDeadlineAt: input.deadlineAt,
        hardDeadlineAt,
        phase: {
          background: true,
          attemptInFlight: false,
          storageStarted: false,
        },
        decodeStored: decodeReplay,
      });
      succeeded = true;
    } catch (error) {
      if (error instanceof CompletionStorageError) {
        storageError = error;
      } else {
        await this.releaseAfterFailure(input, requestId, error);
      }
    }
    await this.settleBackground(
      input,
      succeeded,
      storageError,
      controller,
      hardTimer,
    );
  }

  private async finishStorageInBackground(
    input: AnyKeyedExecutionInput,
    stored: Promise<unknown>,
    controller: AbortController,
    hardTimer: ReturnType<typeof setTimeout>,
  ): Promise<void> {
    let succeeded = false;
    let storageError: CompletionStorageError | undefined;
    try {
      await stored;
      succeeded = true;
    } catch (error) {
      // Counting, logging, and markFailed already happened in the retry loop.
      if (error instanceof CompletionStorageError) {
        storageError = error;
      }
    }
    await this.settleBackground(
      input,
      succeeded,
      storageError,
      controller,
      hardTimer,
    );
  }

  private async settleBackground(
    input: AnyKeyedExecutionInput,
    succeeded: boolean,
    storageError: CompletionStorageError | undefined,
    controller: AbortController,
    hardTimer: ReturnType<typeof setTimeout>,
  ): Promise<void> {
    if (succeeded) {
      try {
        await input.backgroundLifecycle?.completed?.();
      } catch {
        // A listener failing must not turn a stored result into a failed one.
      }
    } else if (storageError !== undefined) {
      try {
        await input.backgroundLifecycle?.failed?.(storageError.publicError);
      } catch {
        // The unstored result is already counted and logged; a listener
        // failing cannot rewrite that, only lose its own record.
      }
    }
    try {
      await input.backgroundLifecycle?.settled();
    } catch {
      // The request outcome is already stored; permit cleanup cannot rewrite it.
    }
    clearTimer(hardTimer);
    controller.abort();
  }

  private async releaseAfterFailure(
    input: AnyKeyedExecutionInput,
    requestId: string,
    error: unknown,
  ): Promise<void> {
    const attempt: IdempotencyAttemptInput = {
      organizationId: input.organizationId,
      operation: input.operation,
      actorScope: input.actorScope,
      idempotencyKey: input.idempotencyKey,
      requestId,
    };
    try {
      if (isClientError(error)) {
        await this.repository.delete(attempt);
      } else {
        await this.repository.markFailed(attempt);
      }
    } catch {
      // Keep the original downstream/client error; expiry makes the attempt reclaimable.
    }
  }
}

function requiredEnvironment(
  input: Pick<IdempotencyExecutionInput, 'scope' | 'environment'>,
): IdempotencyEnvironment {
  if (input.environment !== 'production' && input.environment !== 'sandbox') {
    throw internalError(
      'Idempotency environment is required for gateway operations',
    );
  }
  return input.environment;
}

function actorScope(
  input: Pick<IdempotencyExecutionInput, 'scope' | 'actorId' | 'environment'>,
): string {
  if (input.scope === 'management') {
    return input.actorId;
  }
  const environment = requiredEnvironment(input);
  // Production keeps the pre-existing empty actor_scope so active Production
  // and N-1 rollback replays stay readable across cutover (#2402).
  return environment === 'production' ? '' : environment;
}

function fingerprintEnvironment(
  input: Pick<IdempotencyExecutionInput, 'scope' | 'environment'>,
): IdempotencyEnvironment | null {
  return input.scope === 'management' ? null : requiredEnvironment(input);
}
