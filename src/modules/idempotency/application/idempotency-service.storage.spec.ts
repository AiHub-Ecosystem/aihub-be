import { AppError } from '@/common/errors/app-error';
import { InMemoryIdempotencyRepository } from '@/modules/idempotency/testing/in-memory-idempotency.repository';
import {
  FakeRepository,
  input,
  withFakeTimers,
} from '../../../../test/support/idempotency/idempotency-service.spec-support';
import type { CompleteIdempotencyInput } from './idempotency-repository.port';
import { IdempotencyService } from './idempotency-service';

function transientStorageError(): Error {
  return Object.assign(new Error('Connection terminated unexpectedly'), {
    name: 'PrismaClientInitializationError',
    code: 'P1001',
  });
}

function storageLogger() {
  return { unstoredResult: jest.fn() };
}

function unstoredRecorder() {
  return { recordUnstoredResult: jest.fn() };
}

class FlakyCompleteRepository extends FakeRepository {
  attempts = 0;
  readonly attemptTimes: number[] = [];

  constructor(private readonly failuresBeforeSuccess: number) {
    super();
  }

  override complete(completeInput: CompleteIdempotencyInput): Promise<void> {
    this.attempts += 1;
    this.attemptTimes.push(Date.now());
    if (this.attempts <= this.failuresBeforeSuccess) {
      return Promise.reject(transientStorageError());
    }
    return super.complete(completeInput);
  }
}

describe('IdempotencyService completion storage (#498)', () => {
  it('returns the body a completion write replaces in the same transaction', async () => {
    const repository = new InMemoryIdempotencyRepository();
    const service = new IdempotencyService(
      repository,
      Date.now,
      Math.random,
      storageLogger(),
      unstoredRecorder(),
    );
    const original = { status: 'placeholder' };
    const corrected = { status: 'verified', score: 80 };

    const first = await service.execute(
      {
        ...input('req_replacement', 5_000),
        completionWrite: () => async () => corrected,
      },
      async () => original,
      (value) => value as never,
    );
    const replay = await service.execute(
      {
        ...input('req_replacement', 5_000),
        completionWrite: () => async () => corrected,
      },
      async () => {
        throw new Error('replay must not run the work');
      },
      (value) => value as never,
    );

    expect(first).toEqual({ result: corrected, replay: false });
    expect(replay).toEqual({ result: corrected, replay: true });
  });

  it('reports a decode failure after the commit as a malformed body, not an unstored result', async () => {
    const repository = new InMemoryIdempotencyRepository();
    const recorder = unstoredRecorder();
    const service = new IdempotencyService(
      repository,
      Date.now,
      Math.random,
      storageLogger(),
      recorder,
    );

    await expect(
      service.execute(
        {
          ...input('req_decode_failure', 5_000),
          completionWrite: () => async () => ({ stored: true }),
        },
        async () => ({ stored: false }),
        () => {
          throw new Error('stored body is malformed');
        },
      ),
    ).rejects.toThrow('stored body is malformed');
    expect(recorder.recordUnstoredResult).not.toHaveBeenCalled();
  });

  it('retries one transient completion failure and returns the result with work run once', async () => {
    const repository = new FlakyCompleteRepository(1);
    const service = new IdempotencyService(
      repository,
      Date.now,
      Math.random,
      storageLogger(),
      unstoredRecorder(),
    );
    const work = jest.fn(async () => ({ value: 'done' }));
    let completedWhenResolved = -1;

    const execution = await service
      .execute(input('req_retry_once', 5_000), work, (value) => value as never)
      .then((value) => {
        completedWhenResolved = repository.completed.length;
        return value;
      });

    expect(execution).toEqual({ result: { value: 'done' }, replay: false });
    expect(work).toHaveBeenCalledTimes(1);
    expect(repository.attempts).toBe(2);
    expect(completedWhenResolved).toBe(1);
    expect(repository.failed).toHaveLength(0);
  });

  it('does not retry a non-transient completion failure', async () => {
    class BrokenCompleteRepository extends FakeRepository {
      attempts = 0;

      override complete(
        _completeInput: CompleteIdempotencyInput,
      ): Promise<void> {
        this.attempts += 1;
        return Promise.reject(new Error('constraint violated'));
      }
    }
    const repository = new BrokenCompleteRepository();
    const logger = storageLogger();
    const recorder = unstoredRecorder();
    const service = new IdempotencyService(
      repository,
      Date.now,
      Math.random,
      logger,
      recorder,
    );
    const work = jest.fn(async () => ({ value: 'done' }));

    await expect(
      service.execute(
        input('req_broken', 5_000),
        work,
        (value) => value as never,
      ),
    ).rejects.toMatchObject({ code: 'INTERNAL_ERROR', httpStatus: 500 });

    expect(repository.attempts).toBe(1);
    expect(work).toHaveBeenCalledTimes(1);
    expect(repository.failed).toHaveLength(1);
    expect(logger.unstoredResult).toHaveBeenCalledWith(
      expect.objectContaining({ reason: 'foreground_retries_exhausted' }),
    );
    expect(recorder.recordUnstoredResult).toHaveBeenCalledTimes(1);
    expect(recorder.recordUnstoredResult).toHaveBeenCalledWith(
      'foreground_retries_exhausted',
    );
  });

  it('gives up at the response deadline, marks the row failed once, and answers 503', () =>
    withFakeTimers(async () => {
      const repository = new FlakyCompleteRepository(Number.POSITIVE_INFINITY);
      const logger = storageLogger();
      const recorder = unstoredRecorder();
      const service = new IdempotencyService(
        repository,
        Date.now,
        Math.random,
        logger,
        recorder,
      );
      const work = jest.fn(async () => ({ value: 'done' }));

      const outcome = service
        .execute(input('req_exhausted', 100), work, (value) => value as never)
        .catch((error: unknown) => error);
      await jest.advanceTimersByTimeAsync(100);

      expect(await outcome).toMatchObject({
        code: 'DATABASE_UNAVAILABLE',
        httpStatus: 503,
        retryable: true,
      });
      expect(work).toHaveBeenCalledTimes(1);
      expect(repository.attempts).toBeGreaterThan(1);
      expect(repository.failed).toHaveLength(1);
      expect(logger.unstoredResult).toHaveBeenCalledWith(
        expect.objectContaining({ reason: 'foreground_retries_exhausted' }),
      );
      expect(recorder.recordUnstoredResult).toHaveBeenCalledTimes(1);
      expect(recorder.recordUnstoredResult).toHaveBeenCalledWith(
        'foreground_retries_exhausted',
      );
    }));

  it('logs and counts markFailed failing instead of swallowing it, without a duplicate markFailed', () =>
    withFakeTimers(async () => {
      class MarkFailedFailureRepository extends FlakyCompleteRepository {
        markFailedAttempts = 0;

        constructor() {
          super(Number.POSITIVE_INFINITY);
        }

        override markFailed(): Promise<void> {
          this.markFailedAttempts += 1;
          return Promise.reject(transientStorageError());
        }
      }
      const repository = new MarkFailedFailureRepository();
      const logger = storageLogger();
      const recorder = unstoredRecorder();
      const service = new IdempotencyService(
        repository,
        Date.now,
        Math.random,
        logger,
        recorder,
      );

      const outcome = service
        .execute(
          input('req_mark_failed', 100),
          async () => ({ value: 'secret-result' }),
          (value) => value as never,
        )
        .catch((error: unknown) => error);
      await jest.advanceTimersByTimeAsync(100);

      expect(await outcome).toMatchObject({ code: 'DATABASE_UNAVAILABLE' });
      expect(repository.markFailedAttempts).toBe(1);
      expect(logger.unstoredResult).toHaveBeenCalledTimes(1);
      expect(logger.unstoredResult).toHaveBeenCalledWith(
        expect.objectContaining({ reason: 'mark_failed_failed' }),
      );
      const logged = JSON.stringify(logger.unstoredResult.mock.calls);
      expect(logged).not.toContain('grade-1');
      expect(logged).not.toContain('secret-result');
      expect(recorder.recordUnstoredResult).toHaveBeenCalledTimes(1);
      expect(recorder.recordUnstoredResult).toHaveBeenCalledWith(
        'mark_failed_failed',
      );
    }));

  it('answers 504 at the response deadline while a completion write hangs, then stores and replays', () =>
    withFakeTimers(async () => {
      class HangingRepository extends InMemoryIdempotencyRepository {
        release: (() => void) | undefined;

        override async complete(
          completeInput: CompleteIdempotencyInput,
        ): Promise<unknown> {
          await new Promise<void>((resolve) => {
            this.release = resolve;
          });
          return super.complete(completeInput);
        }
      }
      const repository = new HangingRepository();
      const service = new IdempotencyService(
        repository,
        Date.now,
        Math.random,
        storageLogger(),
        unstoredRecorder(),
      );
      const lifecycle = {
        started: jest.fn(),
        settled: jest.fn(),
        completed: jest.fn(),
      };
      const work = jest.fn(async () => ({ value: 'done' }));

      const outcome = service
        .execute(
          { ...input('req_hanging', 100), backgroundLifecycle: lifecycle },
          work,
          (value) => value as never,
        )
        .catch((error: unknown) => error);
      await jest.advanceTimersByTimeAsync(100);

      expect(await outcome).toMatchObject({ code: 'AI_SERVICE_TIMEOUT' });
      expect(lifecycle.started).toHaveBeenCalledTimes(1);
      expect(lifecycle.completed).not.toHaveBeenCalled();

      repository.release?.();
      await jest.advanceTimersByTimeAsync(0);

      expect(lifecycle.completed).toHaveBeenCalledTimes(1);
      expect(lifecycle.settled).toHaveBeenCalledTimes(1);

      const replayWork = jest.fn(async () => ({ value: 'again' }));
      const replay = await service.execute(
        {
          ...input('req_hanging_replay', 100),
          backgroundLifecycle: lifecycle,
        },
        replayWork,
        (value) => value as never,
      );
      expect(replay).toEqual({ result: { value: 'done' }, replay: true });
      expect(replayWork).not.toHaveBeenCalled();
      expect(work).toHaveBeenCalledTimes(1);
    }));

  it('counts background exhaustion when storage keeps failing past the hard deadline', () =>
    withFakeTimers(async () => {
      const repository = new FlakyCompleteRepository(Number.POSITIVE_INFINITY);
      const logger = storageLogger();
      const recorder = unstoredRecorder();
      const service = new IdempotencyService(
        repository,
        Date.now,
        Math.random,
        logger,
        recorder,
      );
      const lifecycle = {
        started: jest.fn(),
        settled: jest.fn(),
        completed: jest.fn(),
        failed: jest.fn(),
      };
      const claimTime = Date.now();
      let resolveWork: ((value: { value: string }) => void) | undefined;
      const work = jest.fn(
        () =>
          new Promise<{ value: string }>((resolve) => {
            resolveWork = resolve;
          }),
      );

      const outcome = service
        .execute(
          {
            ...input('req_background_exhausted', 50),
            backgroundLifecycle: lifecycle,
          },
          work,
          (value) => value as never,
        )
        .catch((error: unknown) => error);
      await jest.advanceTimersByTimeAsync(50);
      expect(await outcome).toMatchObject({ code: 'AI_SERVICE_TIMEOUT' });

      resolveWork?.({ value: 'done' });
      await jest.advanceTimersByTimeAsync(200);

      expect(repository.failed).toHaveLength(1);
      expect(lifecycle.completed).not.toHaveBeenCalled();
      expect(lifecycle.failed).toHaveBeenCalledTimes(1);
      expect(lifecycle.failed).toHaveBeenCalledWith(
        expect.objectContaining({ code: 'DATABASE_UNAVAILABLE' }),
      );
      expect(lifecycle.settled).toHaveBeenCalledTimes(1);
      // Hard deadline is claim + 2*50ms: no attempt starts at or past it.
      expect(repository.attemptTimes.length).toBeGreaterThan(0);
      expect(
        repository.attemptTimes.every((time) => time < claimTime + 100),
      ).toBe(true);
      expect(logger.unstoredResult).toHaveBeenCalledWith(
        expect.objectContaining({ reason: 'background_retries_exhausted' }),
      );
      expect(recorder.recordUnstoredResult).toHaveBeenCalledTimes(1);
      expect(recorder.recordUnstoredResult).toHaveBeenCalledWith(
        'background_retries_exhausted',
      );
    }));

  it('releases the reservation and keeps a 4xx completion refusal without marking it failed', async () => {
    const repository = new InMemoryIdempotencyRepository();
    const logger = storageLogger();
    const recorder = unstoredRecorder();
    const service = new IdempotencyService(
      repository,
      Date.now,
      Math.random,
      logger,
      recorder,
    );
    let refuse = true;

    const run = async () =>
      await service.execute(
        {
          ...input('req_limit_refusal', 5_000),
          completionWrite: () => async () => {
            if (refuse) {
              throw new AppError({
                code: 'RATE_LIMITED',
                message: 'Attempt limit exceeded',
                retryable: true,
                retryAfterMs: 12_000,
              });
            }
            return { stored: true };
          },
        },
        async () => ({ stored: false }),
        (value) => value as never,
      );

    await expect(run()).rejects.toMatchObject({
      code: 'RATE_LIMITED',
      httpStatus: 429,
      retryAfterMs: 12_000,
    });
    expect(logger.unstoredResult).not.toHaveBeenCalled();
    expect(recorder.recordUnstoredResult).not.toHaveBeenCalled();

    refuse = false;
    await expect(run()).resolves.toEqual({
      result: { stored: true },
      replay: false,
    });
  });

  it('releases the reservation when an in-flight completion write refuses after the response deadline', () =>
    withFakeTimers(async () => {
      const repository = new InMemoryIdempotencyRepository();
      const logger = storageLogger();
      const recorder = unstoredRecorder();
      const service = new IdempotencyService(
        repository,
        Date.now,
        Math.random,
        logger,
        recorder,
      );
      const lifecycle = {
        started: jest.fn(),
        settled: jest.fn(),
        completed: jest.fn(),
        failed: jest.fn(),
      };
      let release: (() => void) | undefined;
      let refuse = true;

      const run = (requestId: string) =>
        service.execute(
          {
            ...input(requestId, 100),
            backgroundLifecycle: lifecycle,
            completionWrite: () => async () => {
              if (refuse) {
                await new Promise<void>((resolve) => {
                  release = resolve;
                });
                throw new AppError({
                  code: 'RATE_LIMITED',
                  message: 'Attempt limit exceeded',
                  retryable: true,
                  retryAfterMs: 12_000,
                });
              }
              return { stored: true };
            },
          },
          async () => ({ stored: false }),
          (value) => value as never,
        );

      const outcome = run('req_bg_refusal').catch((error: unknown) => error);
      await jest.advanceTimersByTimeAsync(100);

      expect(await outcome).toMatchObject({ code: 'AI_SERVICE_TIMEOUT' });
      expect(lifecycle.started).toHaveBeenCalledTimes(1);
      expect(lifecycle.settled).not.toHaveBeenCalled();

      release?.();
      await jest.advanceTimersByTimeAsync(0);

      expect(lifecycle.completed).not.toHaveBeenCalled();
      expect(lifecycle.failed).not.toHaveBeenCalled();
      expect(lifecycle.settled).toHaveBeenCalledTimes(1);
      expect(logger.unstoredResult).not.toHaveBeenCalled();
      expect(recorder.recordUnstoredResult).not.toHaveBeenCalled();

      refuse = false;
      await expect(run('req_bg_refusal_retry')).resolves.toEqual({
        result: { stored: true },
        replay: false,
      });
    }));
});
