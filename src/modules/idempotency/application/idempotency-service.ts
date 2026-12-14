import {
  AppError,
  internalError,
  timeoutError,
} from '@/common/errors/app-error';
import { isDownstreamFault } from '@/common/errors/downstream-fault';
import { jitteredRetryAfterMs } from '@/common/errors/retry-jitter';
import { backgroundHardDeadlineMs } from '@/common/http/runtime/shutdown-budget';
import { isRecord } from '@/common/is-record';
import {
  databaseUnavailableError,
  isPostgresUnavailable,
} from '@/common/postgres/postgres-unavailable-error';
import {
  type IdempotencyEnvironment,
  type IdempotencyFingerprintInput,
  createIdempotencyFingerprint,
} from './idempotency-fingerprint';
import { idempotencyMode } from './idempotency-operation';
import type {
  CompleteIdempotencyInput,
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
  MeteringEvidenceCompletion,
  MeteringEvidenceSnapshot,
} from './idempotency-service.port';

type KeyedIdempotencyExecutionInput = IdempotencyExecutionInput & {
  readonly idempotencyKey: string;
  readonly actorScope: string;
};

export const IDEMPOTENCY_RETENTION_MS = 24 * 60 * 60 * 1_000;

class ResponseDeadlineReached extends Error {}
class HardDeadlineReached extends Error {}
class CompletionStorageError extends Error {
  constructor(readonly publicError: AppError) {
    super(publicError.message);
  }
}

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

function storageError(cause: unknown): AppError {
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

function clearTimer(timer: ReturnType<typeof setTimeout>): void {
  clearTimeout(timer);
}

/**
 * The dispatch telemetry a stored result carries, read structurally: the
 * idempotency module stores results for many operations, and only the
 * graded ones carry these fields. Anything absent or malformed stays out.
 */
function meteringSnapshot(
  result: unknown,
  completion: MeteringEvidenceCompletion,
  completedAt: Date,
): MeteringEvidenceSnapshot {
  if (!isRecord(result)) return { completion, completedAt };
  const usageValue = result['usage'];
  const usage = isRecord(usageValue)
    ? {
        ...(typeof usageValue['inputTokens'] === 'number'
          ? { inputTokens: usageValue['inputTokens'] }
          : {}),
        ...(typeof usageValue['outputTokens'] === 'number'
          ? { outputTokens: usageValue['outputTokens'] }
          : {}),
        ...(typeof usageValue['totalTokens'] === 'number'
          ? { totalTokens: usageValue['totalTokens'] }
          : {}),
      }
    : undefined;
  const modelsValue = result['models'];
  const models = Array.isArray(modelsValue)
    ? modelsValue.flatMap((model) => {
        if (!isRecord(model)) return [];
        const { provider, name } = model;
        return typeof provider === 'string' && typeof name === 'string'
          ? [{ provider, name }]
          : [];
      })
    : undefined;
  return {
    completion,
    completedAt,
    ...(usage === undefined || Object.keys(usage).length === 0
      ? {}
      : { usage }),
    ...(models === undefined || models.length === 0 ? {} : { models }),
    ...(typeof result['downstreamMs'] === 'number'
      ? { downstreamMs: result['downstreamMs'] }
      : {}),
    ...(typeof result['aiProcessingMs'] === 'number'
      ? { aiProcessingMs: result['aiProcessingMs'] }
      : {}),
  };
}

export class IdempotencyService implements IdempotencyServicePort {
  constructor(
    private readonly repository: IdempotencyRepositoryPort,
    private readonly now: () => number = Date.now,
    private readonly random: () => number = Math.random,
  ) {}

  async findCompletedReplay(
    input: CompletedReplayLookupInput,
  ): ReturnType<NonNullable<IdempotencyServicePort['findCompletedReplay']>> {
    if (
      this.repository.findCompletedMatch === undefined ||
      idempotencyMode(input.operation) === 'none'
    ) {
      return undefined;
    }

    try {
      return await this.repository.findCompletedMatch({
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
    } catch (error) {
      throw storageError(error);
    }
  }

  async execute<T>(
    input: IdempotencyExecutionInput,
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

    const keyedInput: KeyedIdempotencyExecutionInput = {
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
        return { result: decodeReplay(reservation.responseBody), replay: true };
      } catch (error) {
        throw malformedReplayError(error);
      }
    }

    return this.executeClaimed(keyedInput, reservation.requestId, work);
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
    input: KeyedIdempotencyExecutionInput,
    requestId: string,
    work: IdempotencyWork<T>,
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

    try {
      const responseDeadline = new Promise<never>((_, reject) => {
        responseTimer = setTimeout(
          () => reject(new ResponseDeadlineReached()),
          remainingResponseMs,
        );
      });
      const result = await Promise.race([workPromise, responseDeadline]);
      if (responseTimer !== undefined) {
        clearTimer(responseTimer);
      }
      clearTimer(hardTimer);
      await this.complete(input, requestId, result, 'foreground');
      return { result, replay: false };
    } catch (error) {
      if (error instanceof ResponseDeadlineReached) {
        background = true;
        input.backgroundLifecycle?.started();
        void this.finishInBackground(
          input,
          requestId,
          workPromise,
          hardDeadline,
          controller,
          hardTimer,
        );
        throw timeoutError();
      }

      if (responseTimer !== undefined) {
        clearTimer(responseTimer);
      }
      clearTimer(hardTimer);
      controller.abort();
      if (error instanceof CompletionStorageError) {
        throw error.publicError;
      }
      await this.releaseAfterFailure(input, requestId, error);
      throw error;
    } finally {
      if (responseTimer !== undefined) {
        clearTimer(responseTimer);
      }
      if (!background) {
        clearTimer(hardTimer);
      }
    }
  }

  private async finishInBackground<T>(
    input: KeyedIdempotencyExecutionInput,
    requestId: string,
    workPromise: Promise<T>,
    hardDeadline: Promise<never>,
    controller: AbortController,
    hardTimer: ReturnType<typeof setTimeout>,
  ): Promise<void> {
    try {
      const result = await Promise.race([workPromise, hardDeadline]);
      await this.complete(input, requestId, result, 'background_completion');
      try {
        await input.backgroundLifecycle?.completed?.();
      } catch {
        // A listener failing must not turn a stored result into a failed one.
      }
    } catch (error) {
      if (!(error instanceof CompletionStorageError)) {
        await this.releaseAfterFailure(input, requestId, error);
      }
    } finally {
      try {
        await input.backgroundLifecycle?.settled();
      } catch {
        // The request outcome is already stored; permit cleanup cannot rewrite it.
      }
      clearTimer(hardTimer);
      controller.abort();
    }
  }

  private async complete<T>(
    input: KeyedIdempotencyExecutionInput,
    requestId: string,
    result: T,
    completion: MeteringEvidenceCompletion,
  ): Promise<void> {
    let responseBody: unknown = result;
    if (
      input.operation === 'writing.v2.practice-sessions.micro-exercises.create'
    ) {
      if (!isRecord(result))
        throw internalError('Invalid practice-session replay');
      responseBody = { ...result, end_user_id: input.actorId };
    }
    const completeInput: CompleteIdempotencyInput = {
      organizationId: input.organizationId,
      operation: input.operation,
      actorScope: input.actorScope,
      idempotencyKey: input.idempotencyKey,
      requestId,
      responseStatus: input.responseStatus ?? 200,
      responseBody,
      ...this.meteringEvidenceFor(input, result, completion),
    };
    try {
      await this.repository.complete(completeInput);
    } catch (error) {
      if (input.scope === 'management') {
        throw new CompletionStorageError(storageError(error));
      }
      try {
        await this.repository.markFailed(completeInput);
      } catch {
        // The expiry window still allows a later attempt to reclaim the row.
      }
      throw storageError(error);
    }
  }

  /**
   * The evidence rides with the result (#510): snapshot it from the result
   * being stored, in the same call that completes the record. A snapshot
   * failure degrades to the pre-#510 behaviour — the result is still stored,
   * only its recovery evidence is missing — because losing the result to
   * an evidence bug would be the worse failure.
   */
  private meteringEvidenceFor<T>(
    input: KeyedIdempotencyExecutionInput,
    result: T,
    completion: MeteringEvidenceCompletion,
  ): Pick<CompleteIdempotencyInput, 'meteringEvidence'> {
    if (input.storeMeteringEvidence === undefined) return {};
    let evidence: unknown;
    try {
      evidence = input.storeMeteringEvidence(
        meteringSnapshot(result, completion, new Date(this.now())),
      );
    } catch {
      return {};
    }
    return evidence === undefined ? {} : { meteringEvidence: evidence };
  }

  private async releaseAfterFailure(
    input: KeyedIdempotencyExecutionInput,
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
