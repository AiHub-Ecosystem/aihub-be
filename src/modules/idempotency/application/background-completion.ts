import {
  type CompletionStorage,
  CompletionStorageError,
} from './idempotency-completion-storage';
import type {
  IdempotencyExecutionInput,
  IdempotencyReplayDecoder,
} from './idempotency-service.port';

/** The fields a background finish or failure reads; the result type is irrelevant. */
export type AnyKeyedExecutionInput = IdempotencyExecutionInput<never> & {
  readonly idempotencyKey: string;
  readonly actorScope: string;
};

/**
 * Finishes work and completion storage that outlived the response, then
 * settles the request's background lifecycle (ADR-0256). Split from
 * `IdempotencyService` so its request path stays readable.
 */
export class BackgroundCompletion {
  constructor(
    private readonly completionStorage: CompletionStorage,
    private readonly releaseAfterFailure: (
      input: AnyKeyedExecutionInput,
      requestId: string,
      error: unknown,
    ) => Promise<void>,
  ) {}

  async finishWork<T>(
    input: IdempotencyExecutionInput<T> & {
      readonly idempotencyKey: string;
      readonly actorScope: string;
    },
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
    await this.settle(input, succeeded, storageError, controller, hardTimer);
  }

  async finishStorage(
    input: AnyKeyedExecutionInput,
    requestId: string,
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
      if (error instanceof CompletionStorageError) {
        // Counting, logging, and markFailed already happened in the retry loop.
        storageError = error;
      } else {
        // A raw refusal bypassed markFailed and still holds the pending row.
        await this.releaseAfterFailure(input, requestId, error);
      }
    }
    await this.settle(input, succeeded, storageError, controller, hardTimer);
  }

  private async settle(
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
    clearTimeout(hardTimer);
    controller.abort();
  }
}
