import { AppError } from '@/common/errors/app-error';
import {
  AtomicRepository,
  FakeRepository,
  input,
  withFakeTimers,
} from '../../../../test/support/idempotency/idempotency-service.spec-support';
import type {
  IdempotencyReservation,
  ReserveIdempotencyInput,
} from './idempotency-repository.port';
import { IdempotencyService } from './idempotency-service';

describe('IdempotencyService', () => {
  it('counts reservation time against the ingress response deadline and keeps work running', async () => {
    class DelayedRepository extends FakeRepository {
      constructor(private readonly delayMs = 30) {
        super();
      }

      override async reserve(
        reservation: ReserveIdempotencyInput,
      ): Promise<IdempotencyReservation> {
        await new Promise((resolve) => setTimeout(resolve, this.delayMs)); // real-timer-ok: reservation is exercised under fake timers
        return super.reserve(reservation);
      }
    }

    jest.useFakeTimers();
    jest.setSystemTime(new Date('2026-09-27T04:00:00.000Z'));
    try {
      const repository = new DelayedRepository();
      const service = new IdempotencyService(repository);
      const lifecycle = { started: jest.fn(), settled: jest.fn() };
      let resolveWork: ((value: { value: string }) => void) | undefined;
      const workPromise = new Promise<{ value: string }>((resolve) => {
        resolveWork = resolve;
      });
      const work = jest.fn(() => workPromise);
      const execution = service.execute(
        { ...input('req_delayed', 40), backgroundLifecycle: lifecycle },
        work,
        () => ({ value: 'unused' }),
      );
      const timeout = execution.catch((error: unknown) => error);

      await jest.advanceTimersByTimeAsync(39);
      expect(work).toHaveBeenCalledTimes(1);
      expect(lifecycle.started).not.toHaveBeenCalled();
      await jest.advanceTimersByTimeAsync(1);
      expect(await timeout).toMatchObject({ code: 'AI_SERVICE_TIMEOUT' });
      expect(lifecycle.started).toHaveBeenCalledTimes(1);
      expect(lifecycle.settled).not.toHaveBeenCalled();

      resolveWork?.({ value: 'finished' });
      await jest.advanceTimersByTimeAsync(0);
      expect(repository.completed[0]?.responseBody).toEqual({
        value: 'finished',
      });
      expect(lifecycle.settled).toHaveBeenCalledTimes(1);

      const expiredRepository = new DelayedRepository(30);
      const expiredWork = jest.fn(async () => ({ value: 'unsent' }));
      const expiredExecution = new IdempotencyService(
        expiredRepository,
      ).execute(input('req_expired', 20), expiredWork, () => ({
        value: 'unused',
      }));
      const expiredTimeout = expiredExecution.catch((error: unknown) => error);
      await jest.advanceTimersByTimeAsync(30);
      expect(await expiredTimeout).toMatchObject({
        code: 'AI_SERVICE_TIMEOUT',
      });
      expect(expiredWork).not.toHaveBeenCalled();
      expect(expiredRepository.failed).toHaveLength(1);
    } finally {
      jest.useRealTimers();
    }
  });

  it('marks metering evidence as background_completion when work finishes in background (#510)', () =>
    withFakeTimers(async () => {
      const repository = new FakeRepository();
      repository.nextReservations.push({
        kind: 'claimed',
        requestId: 'req_background_evidence',
      });
      const service = new IdempotencyService(repository);
      const result = {
        data: { score: 7 },
        downstreamMs: 90,
        usage: { inputTokens: 3, outputTokens: 2, totalTokens: 5 },
      };
      let resolveWork: ((value: typeof result) => void) | undefined;
      const workPromise = new Promise<typeof result>((resolve) => {
        resolveWork = resolve;
      });
      const completions: string[] = [];

      const timedOut = service
        .execute(
          {
            ...input('req_background_evidence', 50),
            backgroundLifecycle: { started: jest.fn(), settled: jest.fn() },
            storeMeteringEvidence: (snapshot) => {
              completions.push(snapshot.completion);
              return { requestId: snapshot.completion };
            },
          },
          () => workPromise,
          () => result,
        )
        .catch((error: unknown) => error);
      await jest.advanceTimersByTimeAsync(50);
      expect(await timedOut).toMatchObject({ code: 'AI_SERVICE_TIMEOUT' });

      resolveWork?.(result);
      await jest.advanceTimersByTimeAsync(0);

      expect(completions).toEqual(['background_completion']);
      expect(repository.completed[0]?.meteringEvidence).toEqual({
        requestId: 'background_completion',
      });
    }));

  it('signals background lifecycle around work that outlives the response deadline', () =>
    withFakeTimers(async () => {
      const repository = new FakeRepository();
      repository.nextReservations.push({
        kind: 'claimed',
        requestId: 'req_background_lifecycle',
      });
      const service = new IdempotencyService(repository);
      let resolveWork: ((value: { value: string }) => void) | undefined;
      const workPromise = new Promise<{ value: string }>((resolve) => {
        resolveWork = resolve;
      });
      const lifecycle = {
        started: jest.fn(),
        settled: jest.fn(),
      };

      const timedOut = service
        .execute(
          {
            ...input('req_background_lifecycle', 50),
            backgroundLifecycle: lifecycle,
          },
          () => workPromise,
          () => ({ value: 'unused' }),
        )
        .catch((error: unknown) => error);
      await jest.advanceTimersByTimeAsync(50);
      expect(await timedOut).toMatchObject({ code: 'AI_SERVICE_TIMEOUT' });

      expect(lifecycle.started).toHaveBeenCalledTimes(1);
      expect(lifecycle.settled).not.toHaveBeenCalled();

      resolveWork?.({ value: 'done' });
      await jest.advanceTimersByTimeAsync(0);

      expect(lifecycle.settled).toHaveBeenCalledTimes(1);
    }));

  it('answers a 125-second request with a timeout and still completes the record when the work ends 100 seconds later (#1455)', async () => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2026-11-01T04:00:00.000Z'));
    try {
      const repository = new FakeRepository();
      repository.nextReservations.push({
        kind: 'claimed',
        requestId: 'req_writing_v2',
      });
      const lifecycle = {
        started: jest.fn(),
        settled: jest.fn(),
        completed: jest.fn(),
      };
      let resolveWork: ((value: { value: string }) => void) | undefined;
      const work = new Promise<{ value: string }>((resolve) => {
        resolveWork = resolve;
      });
      const outcome = new IdempotencyService(repository)
        .execute(
          {
            ...input('req_writing_v2', 125_000),
            backgroundLifecycle: lifecycle,
          },
          () => work,
          () => ({ value: 'unused' }),
        )
        .catch((error: unknown) => error);

      await jest.advanceTimersByTimeAsync(125_000);
      expect(await outcome).toMatchObject({ code: 'AI_SERVICE_TIMEOUT' });
      expect(lifecycle.started).toHaveBeenCalledTimes(1);
      expect(lifecycle.settled).not.toHaveBeenCalled();

      await jest.advanceTimersByTimeAsync(100_000);
      resolveWork?.({ value: 'graded' });
      await jest.advanceTimersByTimeAsync(0);

      expect(repository.completed[0]?.responseBody).toEqual({
        value: 'graded',
      });
      expect(lifecycle.completed).toHaveBeenCalledTimes(1);
      expect(lifecycle.settled).toHaveBeenCalledTimes(1);
    } finally {
      jest.useRealTimers();
    }
  });

  it.each([
    ['stores its result', true, 1],
    ['fails', false, 0],
  ])(
    'reports background completion only when the late work %s',
    (_label, succeeds, completions) =>
      withFakeTimers(async () => {
        const repository = new FakeRepository();
        const service = new IdempotencyService(repository);
        let finish: ((ok: boolean) => void) | undefined;
        const workPromise = new Promise<{ value: string }>(
          (resolve, reject) => {
            finish = (ok) =>
              ok ? resolve({ value: 'done' }) : reject(new Error('downstream'));
          },
        );
        const lifecycle = {
          started: jest.fn(),
          settled: jest.fn(),
          completed: jest.fn(),
        };

        const timedOut = service
          .execute(
            {
              ...input('req_background_completed', 50),
              backgroundLifecycle: lifecycle,
            },
            () => workPromise,
            () => ({ value: 'unused' }),
          )
          .catch((error: unknown) => error);
        await jest.advanceTimersByTimeAsync(50);
        expect(await timedOut).toMatchObject({ code: 'AI_SERVICE_TIMEOUT' });
        expect(lifecycle.completed).not.toHaveBeenCalled();

        finish?.(succeeds);
        await jest.advanceTimersByTimeAsync(0);

        expect({
          completed: lifecycle.completed.mock.calls.length,
          stored: repository.completed.length,
          settled: lifecycle.settled.mock.calls.length,
        }).toEqual({ completed: completions, stored: completions, settled: 1 });
      }),
  );

  it('does not report background completion for work that answered in time', async () => {
    const repository = new FakeRepository();
    const service = new IdempotencyService(repository);
    const lifecycle = {
      started: jest.fn(),
      settled: jest.fn(),
      completed: jest.fn(),
    };

    await service.execute(
      { ...input('req_in_time'), backgroundLifecycle: lifecycle },
      async () => ({ value: 'fast' }),
      () => ({ value: 'unused' }),
    );

    expect(lifecycle.completed).not.toHaveBeenCalled();
  });

  it('allows only one downstream execution when two requests race for one key', async () => {
    const repository = new AtomicRepository();
    const service = new IdempotencyService(repository);
    let downstreamCalls = 0;
    const work = async () => {
      downstreamCalls += 1;
      return { value: 'one-call' };
    };

    const results = await Promise.allSettled([
      service.execute(input('req_race_1'), work, () => ({ value: 'replay' })),
      service.execute(input('req_race_2'), work, () => ({ value: 'replay' })),
    ]);

    expect(
      results.filter((result) => result.status === 'fulfilled'),
    ).toHaveLength(1);
    expect(
      results.filter((result) => result.status === 'rejected'),
    ).toHaveLength(1);
    expect(downstreamCalls).toBe(1);
    expect(repository.completeCount).toBe(1);
  });

  it('marks a sent request failed at the hard deadline if the work ignores cancellation', async () => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2026-11-03T00:00:00.000Z'));
    try {
      const repository = new FakeRepository();
      repository.nextReservations.push({
        kind: 'claimed',
        requestId: 'req_hard',
      });
      const service = new IdempotencyService(repository);
      let workSignal: AbortSignal | undefined;

      const lifecycle = { started: jest.fn(), settled: jest.fn() };
      const timedOut = service
        .execute(
          { ...input('req_hard', 5), backgroundLifecycle: lifecycle },
          ({ signal }) => {
            workSignal = signal;
            return new Promise<{ value: string }>(() => undefined);
          },
          () => ({ value: 'unused' }),
        )
        .catch((error: unknown) => error);
      await jest.advanceTimersByTimeAsync(5);
      expect(await timedOut).toMatchObject({ code: 'AI_SERVICE_TIMEOUT' });
      expect(lifecycle.started).toHaveBeenCalledTimes(1);
      await jest.advanceTimersByTimeAsync(5);
      expect(lifecycle.settled).toHaveBeenCalledTimes(1);
      expect(repository.failed[0]?.requestId).toBe('req_hard');
      expect(workSignal?.reason).toMatchObject({ name: 'TimeoutError' });
    } finally {
      jest.useRealTimers();
    }
  });

  // A downstream 401 or 403 blames AIHUB's credential, so the attempt is marked
  // failed like a 5xx. A 408 or 425 processed nothing, so the key is freed for
  // an immediate retry like any other 4xx (#845).
  it.each([
    [401, 'AI_SERVICE_UNAVAILABLE', 503, 'failed'],
    [403, 'AI_SERVICE_UNAVAILABLE', 503, 'failed'],
    [403, 'NOT_FOUND', 404, 'deleted'],
    [408, 'AI_SERVICE_ERROR', 502, 'deleted'],
    [425, 'AI_SERVICE_ERROR', 502, 'deleted'],
  ] as const)(
    'on a downstream %i answered as %s (%i) the attempt is %s',
    async (downstreamStatus, code, _httpStatus, outcome) => {
      const repository = new FakeRepository();
      const service = new IdempotencyService(repository);
      const error = new AppError({
        code,
        message: 'downstream answered',
        retryable: true,
        downstreamStatus,
      });

      await expect(
        service.execute(
          input('req_downstream'),
          async () => {
            throw error;
          },
          () => ({ value: 'unused' }),
        ),
      ).rejects.toBe(error);

      expect(repository.failed).toHaveLength(outcome === 'failed' ? 1 : 0);
      expect(repository.deleted).toHaveLength(outcome === 'deleted' ? 1 : 0);
    },
  );
});
