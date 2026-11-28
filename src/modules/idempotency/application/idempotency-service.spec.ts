import { AppError } from '@/common/errors/app-error';
import { isRecord } from '@/common/is-record';
import type {
  CompleteIdempotencyInput,
  HasCompletedIdempotencyMatchInput,
  IdempotencyAttemptInput,
  IdempotencyRepositoryPort,
  IdempotencyReservation,
  ReserveIdempotencyInput,
} from './idempotency-repository.port';
import {
  IDEMPOTENCY_RETENTION_MS,
  IN_FLIGHT_RETRY_AFTER_MS,
  IdempotencyService,
} from './idempotency-service';

class FakeRepository implements IdempotencyRepositoryPort {
  nextReservations: IdempotencyReservation[] = [];
  reserved: ReserveIdempotencyInput[] = [];
  completed: CompleteIdempotencyInput[] = [];
  failed: IdempotencyAttemptInput[] = [];
  deleted: IdempotencyAttemptInput[] = [];
  completedMatch: { responseStatus: number; responseBody: unknown } | undefined;
  completedMatchInputs: HasCompletedIdempotencyMatchInput[] = [];

  reserve(input: ReserveIdempotencyInput): Promise<IdempotencyReservation> {
    this.reserved.push(input);
    return Promise.resolve(
      this.nextReservations.shift() ?? {
        kind: 'claimed',
        requestId: input.requestId,
      },
    );
  }

  complete(input: CompleteIdempotencyInput): Promise<void> {
    this.completed.push(input);
    return Promise.resolve();
  }

  markFailed(input: IdempotencyAttemptInput): Promise<void> {
    this.failed.push(input);
    return Promise.resolve();
  }

  delete(input: IdempotencyAttemptInput): Promise<void> {
    this.deleted.push(input);
    return Promise.resolve();
  }

  cleanupExpired(): Promise<number> {
    return Promise.resolve(0);
  }

  findCompletedMatch(
    input: HasCompletedIdempotencyMatchInput,
  ): Promise<{ responseStatus: number; responseBody: unknown } | undefined> {
    this.completedMatchInputs.push(input);
    return Promise.resolve(this.completedMatch);
  }
}

class AtomicRepository implements IdempotencyRepositoryPort {
  private claimed = false;
  completeCount = 0;

  async reserve(
    input: ReserveIdempotencyInput,
  ): Promise<IdempotencyReservation> {
    if (this.claimed) {
      return { kind: 'conflict', reason: 'pending' };
    }
    this.claimed = true;
    return { kind: 'claimed', requestId: input.requestId };
  }

  complete(_input: CompleteIdempotencyInput): Promise<void> {
    this.completeCount += 1;
    return Promise.resolve();
  }

  markFailed(_input: IdempotencyAttemptInput): Promise<void> {
    return Promise.resolve();
  }

  delete(_input: IdempotencyAttemptInput): Promise<void> {
    return Promise.resolve();
  }

  cleanupExpired(): Promise<number> {
    return Promise.resolve(0);
  }
}

// `timeoutMs` is the response deadline and, doubled, the hard deadline. A test
// that needs the response deadline to fire first and the hard one not to (a
// background completion) must leave a gap a loaded CI runner cannot overtake;
// 5 ms against 10 ms did not (#1448).
function input(requestId = 'req_1', timeoutMs = 50) {
  return {
    organizationId: 'org_acme',
    operation: 'writing.task1.grade' as const,
    idempotencyKey: 'grade-1',
    actorId: 'user_1',
    requestBody: { answer: 'hello' },
    requestId,
    timeoutMs,
    signal: new AbortController().signal,
    deadlineAt: new Date(Date.now() + timeoutMs),
  };
}

async function withFakeTimers(run: () => Promise<void>): Promise<void> {
  jest.useFakeTimers();
  jest.setSystemTime(new Date('2026-11-03T00:00:00.000Z'));
  try {
    await run();
  } finally {
    jest.useRealTimers();
  }
}

describe('IdempotencyService', () => {
  it('stores the practice-session replay owner without changing key scope or leaking it into the result', async () => {
    const repository = new FakeRepository();
    const service = new IdempotencyService(repository, () => 1_000);
    const result = { data: { exercise: [] } };

    await expect(
      service.execute(
        {
          ...input(),
          operation: 'writing.v2.practice-sessions.micro-exercises.create',
          deadlineAt: new Date(1_050),
        },
        async () => result,
        () => result,
      ),
    ).resolves.toEqual({ result, replay: false });

    expect(repository.completed).toHaveLength(1);
    expect(repository.completed[0]).toMatchObject({
      actorScope: '',
      responseBody: { ...result, end_user_id: 'user_1' },
    });
  });

  it('checks for an exact completed gateway replay without reserving or changing the record', async () => {
    const repository = new FakeRepository();
    repository.completedMatch = {
      responseStatus: 200,
      responseBody: { result: 'stored' },
    };
    const service = new IdempotencyService(repository, () => 1_000);

    await expect(
      service.findCompletedReplay({
        organizationId: 'org_acme',
        operation: 'writing.task1.grade',
        actorId: 'user_1',
        idempotencyKey: 'grade-1',
        requestBody: { answer: 'hello' },
      }),
    ).resolves.toEqual({
      responseStatus: 200,
      responseBody: { result: 'stored' },
    });

    expect(repository.completedMatchInputs).toHaveLength(1);
    expect(repository.completedMatchInputs[0]).toMatchObject({
      organizationId: 'org_acme',
      operation: 'writing.task1.grade',
      actorScope: '',
      idempotencyKey: 'grade-1',
    });
    expect(repository.completedMatchInputs[0]?.fingerprintHex).toMatch(
      /^[a-f0-9]{64}$/,
    );
    expect(repository.reserved).toEqual([]);
  });

  it('completes a first attempt and replays the stored result without running work again', async () => {
    const repository = new FakeRepository();
    const service = new IdempotencyService(repository, () => 1_000);
    const work = jest.fn(async () => ({ value: 'graded' }));

    const first = await service.execute(
      { ...input(), deadlineAt: new Date(1_050) },
      work,
      (value) => {
        if (
          !isRecord(value) ||
          !('value' in value) ||
          typeof value['value'] !== 'string'
        ) {
          throw new Error('invalid replay');
        }
        return { value: value['value'] };
      },
    );
    repository.nextReservations.push({
      kind: 'replay',
      responseStatus: 200,
      responseBody: { value: 'graded' },
    });
    const replay = await service.execute(input('req_2'), work, (value) => {
      if (
        !isRecord(value) ||
        !('value' in value) ||
        typeof value['value'] !== 'string'
      ) {
        throw new Error('invalid replay');
      }
      return { value: value['value'] };
    });

    expect(first).toEqual({ result: { value: 'graded' }, replay: false });
    expect(replay).toEqual({ result: { value: 'graded' }, replay: true });
    expect(work).toHaveBeenCalledTimes(1);
    expect(repository.completed).toHaveLength(1);
    expect(repository.reserved[0]?.expiresAt.getTime()).toBe(
      1_000 + IDEMPOTENCY_RETENTION_MS,
    );
  });

  it('runs duplicate admission before returning fingerprint and pending conflicts', async () => {
    const repository = new FakeRepository();
    repository.nextReservations.push(
      { kind: 'conflict', reason: 'fingerprint' },
      { kind: 'conflict', reason: 'pending' },
    );
    const service = new IdempotencyService(repository);
    const beforeDuplicate = jest.fn(async () => undefined);

    await expect(
      service.execute(
        { ...input(), beforeDuplicate },
        async () => ({ value: 'unused' }),
        () => ({ value: 'unused' }),
      ),
    ).rejects.toMatchObject({
      code: 'IDEMPOTENCY_CONFLICT',
      httpStatus: 409,
      retryable: false,
      retryAfterMs: undefined,
    });
    await expect(
      service.execute(
        { ...input(), beforeDuplicate },
        async () => ({ value: 'unused' }),
        () => ({ value: 'unused' }),
      ),
    ).rejects.toMatchObject({
      code: 'IDEMPOTENCY_CONFLICT',
      httpStatus: 409,
      retryable: true,
    });

    expect(beforeDuplicate).toHaveBeenCalledTimes(2);
  });

  it('tells callers refused while the same request runs different instants within the jitter range', async () => {
    const repository = new FakeRepository();
    const service = new IdempotencyService(repository);

    const hints: unknown[] = [];
    for (let index = 0; index < 20; index += 1) {
      repository.nextReservations.push({ kind: 'conflict', reason: 'pending' });
      const refusal = await service
        .execute(
          input(),
          async () => ({ value: 'unused' }),
          () => ({ value: 'unused' }),
        )
        .catch((error: unknown) => error);
      hints.push(refusal instanceof AppError ? refusal.retryAfterMs : -1);
    }

    expect(new Set(hints).size).toBeGreaterThan(1);
    for (const hint of hints) {
      expect(hint).toBeGreaterThanOrEqual(IN_FLIGHT_RETRY_AFTER_MS);
      expect(hint).toBeLessThan(IN_FLIGHT_RETRY_AFTER_MS + 1_000);
    }
  });

  it('deletes the reservation for a client error and keeps retryable failures failed', async () => {
    const repository = new FakeRepository();
    repository.nextReservations.push(
      { kind: 'claimed', requestId: 'req_client' },
      { kind: 'claimed', requestId: 'req_retryable' },
      { kind: 'claimed', requestId: 'req_retryable_again' },
    );
    const service = new IdempotencyService(repository);
    const clientError = new AppError({
      code: 'INVALID_REQUEST',
      message: 'invalid',
      retryable: false,
    });
    const downstreamError = new AppError({
      code: 'AI_SERVICE_UNAVAILABLE',
      message: 'unavailable',
      retryable: true,
    });

    await expect(
      service.execute(
        input('req_client'),
        async () => {
          throw clientError;
        },
        () => ({ value: 'unused' }),
      ),
    ).rejects.toBe(clientError);
    await expect(
      service.execute(
        input('req_retryable'),
        async () => {
          throw downstreamError;
        },
        () => ({ value: 'unused' }),
      ),
    ).rejects.toBe(downstreamError);

    await expect(
      service.execute(
        input('req_retryable_again'),
        async () => ({ value: 'retried' }),
        () => ({ value: 'unused' }),
      ),
    ).resolves.toEqual({ result: { value: 'retried' }, replay: false });

    expect(repository.deleted).toHaveLength(1);
    expect(repository.deleted[0]?.requestId).toBe('req_client');
    expect(repository.failed).toHaveLength(1);
    expect(repository.failed[0]?.requestId).toBe('req_retryable');
    expect(repository.completed[0]?.requestId).toBe('req_retryable_again');
  });

  it('returns timeout at the operation deadline while allowing sent work to complete in the background', async () => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2026-11-03T00:00:00.000Z'));
    try {
      const repository = new FakeRepository();
      repository.nextReservations.push(
        { kind: 'claimed', requestId: 'req_timeout' },
        { kind: 'conflict', reason: 'pending' },
      );
      const service = new IdempotencyService(repository);
      let resolveWork: ((value: { value: string }) => void) | undefined;
      const workPromise = new Promise<{ value: string }>((resolve) => {
        resolveWork = resolve;
      });

      const timedOut = service
        .execute(
          {
            ...input('req_timeout', 10),
            backgroundLifecycle: { started: jest.fn(), settled: jest.fn() },
          },
          () => workPromise,
          () => ({ value: 'unused' }),
        )
        .catch((error: unknown) => error);
      await jest.advanceTimersByTimeAsync(10);
      expect(await timedOut).toMatchObject({
        code: 'AI_SERVICE_TIMEOUT',
        httpStatus: 504,
      });
      await expect(
        service.execute(
          input('req_timeout_retry', 10),
          async () => ({ value: 'unused' }),
          () => ({ value: 'unused' }),
        ),
      ).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });

      resolveWork?.({ value: 'completed-after-timeout' });
      await jest.advanceTimersByTimeAsync(0);
      expect(repository.completed[0]?.responseBody).toEqual({
        value: 'completed-after-timeout',
      });
    } finally {
      jest.useRealTimers();
    }
  });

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

  it('deletes the record when delayed downstream work eventually returns a 4xx', () =>
    withFakeTimers(async () => {
      const repository = new FakeRepository();
      repository.nextReservations.push({
        kind: 'claimed',
        requestId: 'req_background_client_error',
      });
      const service = new IdempotencyService(repository);
      let rejectWork: ((error: unknown) => void) | undefined;
      const workPromise = new Promise<{ value: string }>((_, reject) => {
        rejectWork = reject;
      });
      const downstreamClientError = new AppError({
        code: 'AI_SERVICE_ERROR',
        message: 'downstream rejected the request',
        retryable: false,
        downstreamStatus: 400,
      });

      const timedOut = service
        .execute(
          input('req_background_client_error', 50),
          () => workPromise,
          () => ({ value: 'unused' }),
        )
        .catch((error: unknown) => error);
      await jest.advanceTimersByTimeAsync(50);
      expect(await timedOut).toMatchObject({ code: 'AI_SERVICE_TIMEOUT' });

      rejectWork?.(downstreamClientError);
      await jest.advanceTimersByTimeAsync(0);
      expect(repository.deleted[0]?.requestId).toBe(
        'req_background_client_error',
      );
      expect(repository.failed).toHaveLength(0);
    }));

  it('ignores an idempotency key for operations catalogued as none', async () => {
    const repository = new FakeRepository();
    const service = new IdempotencyService(repository);

    const result = await service.execute(
      {
        ...input(),
        operation: 'speaking.grading',
      },
      async () => ({ value: 'generated' }),
      () => ({ value: 'unused' }),
    );

    expect(result.replay).toBe(false);
    expect(repository.reserved).toHaveLength(0);
  });

  it('rejects a missing key for operations catalogued as required', async () => {
    const repository = new FakeRepository();
    const service = new IdempotencyService(repository);
    const { idempotencyKey: _idempotencyKey, ...withoutKey } = input();

    await expect(
      service.execute(
        withoutKey,
        async () => ({ value: 'unused' }),
        () => ({ value: 'unused' }),
      ),
    ).rejects.toMatchObject({ code: 'INVALID_REQUEST', httpStatus: 400 });
  });

  it('allows optional management operations without a key', async () => {
    const repository = new FakeRepository();
    const service = new IdempotencyService(repository);
    const { idempotencyKey: _idempotencyKey, ...withoutKey } = input();

    const result = await service.execute(
      {
        ...withoutKey,
        operation: 'organizations.invitations.create',
        scope: 'management',
        responseStatus: 201,
      },
      async () => ({ invitationId: 'oiv_1' }),
      () => ({ invitationId: 'oiv_1' }),
    );

    expect(result).toEqual({
      result: { invitationId: 'oiv_1' },
      replay: false,
    });
    expect(repository.reserved).toHaveLength(0);
  });

  it('stores the management success status and actor scope', async () => {
    const repository = new FakeRepository();
    const service = new IdempotencyService(repository);

    await service.execute(
      {
        ...input(),
        operation: 'organizations.invitations.create',
        scope: 'management',
        responseStatus: 201,
      },
      async () => ({ invitationId: 'oiv_1' }),
      () => ({ invitationId: 'oiv_1' }),
    );

    expect(repository.completed[0]).toMatchObject({
      actorScope: 'user_1',
      responseStatus: 201,
    });
    expect(repository.reserved[0]?.actorScope).toBe('user_1');
  });

  it('runs current management authorization before replaying a completed result', async () => {
    const repository = new FakeRepository();
    repository.nextReservations.push({
      kind: 'replay',
      responseStatus: 201,
      responseBody: { invitationId: 'oiv_1' },
    });
    const service = new IdempotencyService(repository);
    const order: string[] = [];
    const authorize = jest.fn(async () => {
      order.push('authorize');
    });
    const admit = jest.fn(async () => {
      order.push('admit');
    });
    const work = jest.fn(async () => ({ invitationId: 'unexpected' }));

    const result = await service.execute(
      {
        ...input(),
        operation: 'organizations.invitations.create',
        scope: 'management',
        responseStatus: 201,
        beforeReplay: authorize,
        beforeDuplicate: admit,
      },
      work,
      (value) => {
        if (
          !isRecord(value) ||
          !('invitationId' in value) ||
          typeof value['invitationId'] !== 'string'
        ) {
          throw new Error('invalid replay');
        }
        return { invitationId: value['invitationId'] };
      },
    );

    expect(result).toEqual({
      result: { invitationId: 'oiv_1' },
      replay: true,
    });
    expect(authorize).toHaveBeenCalledTimes(1);
    expect(admit).toHaveBeenCalledTimes(1);
    expect(order).toEqual(['authorize', 'admit']);
    expect(work).not.toHaveBeenCalled();
  });

  it('keeps a management claim pending when completion storage fails', async () => {
    class CompletionFailureRepository extends FakeRepository {
      override complete(_input: CompleteIdempotencyInput): Promise<void> {
        return Promise.reject(new Error('database unavailable'));
      }
    }

    const repository = new CompletionFailureRepository();
    const service = new IdempotencyService(repository);

    await expect(
      service.execute(
        {
          ...input(),
          operation: 'organizations.invitations.create',
          scope: 'management',
          responseStatus: 201,
        },
        async () => ({ invitationId: 'oiv_1' }),
        () => ({ invitationId: 'oiv_1' }),
      ),
    ).rejects.toMatchObject({ code: 'INTERNAL_ERROR', httpStatus: 500 });

    expect(repository.failed).toHaveLength(0);
    expect(repository.completed).toHaveLength(0);
  });

  it('answers a retryable 503 when the idempotency store is down', async () => {
    class OutageRepository extends FakeRepository {
      override reserve(): Promise<IdempotencyReservation> {
        return Promise.reject(
          Object.assign(new Error('Connection terminated unexpectedly'), {
            name: 'PrismaClientInitializationError',
            code: 'P1001',
          }),
        );
      }
    }

    const service = new IdempotencyService(new OutageRepository());

    await expect(
      service.execute(
        input(),
        async () => ({ grading: 'ok' }),
        () => ({ grading: 'ok' }),
      ),
    ).rejects.toMatchObject({
      code: 'DATABASE_UNAVAILABLE',
      httpStatus: 503,
      retryable: true,
    });
  });
});
