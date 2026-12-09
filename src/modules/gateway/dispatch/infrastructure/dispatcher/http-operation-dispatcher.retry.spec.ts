import { AppError } from '@/common/errors/app-error';
import { getMetrics } from '@/common/observability/metrics/metrics';
import type { DownstreamRetryBudgetPort } from '@/modules/gateway/dispatch/application/policy/downstream-retry-budget.port';
import { DownstreamHttpClient } from '@/modules/gateway/dispatch/infrastructure/http/downstream-http.client';
import { DownstreamCircuitBreakers } from '@/modules/gateway/dispatch/infrastructure/protection/downstream-circuit-breakers';
import { noOpDispatchAttemptRecord } from '@/modules/metering/testing/no-op-dispatch-attempt-record';
import {
  mockAgent,
  registerHttpOperationDispatcherHooks,
  trackCircuitBreakers,
} from '../../../../../../test/support/gateway/http-operation-dispatcher.spec-hooks';
import {
  FakeTokenIssuer,
  context,
  createDispatchFixture,
  fakeDispatchAttempts,
  fakeDownstreamRetryBudget,
  fakeGradeAdapter,
  gradeInput,
} from '../../../../../../test/support/gateway/http-operation-dispatcher.spec-support';
import { createHttpOperationDispatcher } from '../../../../../../test/support/gateway/http-operation-dispatcher.testing';
import { MAX_RETRY_AFTER_MS } from './http-operation-dispatcher';

describe('HttpOperationDispatcher', () => {
  registerHttpOperationDispatcherHooks();

  it('caps a far-future downstream Retry-After below the 32-bit timer ceiling', async () => {
    mockAgent
      .get('https://ai-writing.test')
      .intercept({ method: 'POST', path: '/task-one' })
      .reply(
        503,
        {},
        { headers: { 'retry-after': 'Sat, 06 Nov 2094 08:49:37 GMT' } },
      );
    const retryBudget = fakeDownstreamRetryBudget();
    const { dispatcher, request } = createDispatchFixture(mockAgent, {
      dispatchAttempts: noOpDispatchAttemptRecord,
      retryBudget: retryBudget.port,
    });

    const failure = await dispatcher
      .dispatch('writing.task1.grade', gradeInput, context())
      .catch((error: unknown) => error);

    expect(failure).toMatchObject({
      code: 'AI_SERVICE_ERROR',
      retryAfterMs: MAX_RETRY_AFTER_MS,
    });
    expect(request).toHaveBeenCalledTimes(1);
    expect(retryBudget.reserveRetry).not.toHaveBeenCalled();
    mockAgent.assertNoPendingInterceptors();
  });

  it.each([400, 500, 502])(
    'does not retry downstream status %i for a POST operation',
    async (status) => {
      const attempts = fakeDispatchAttempts();
      const pool = mockAgent.get('https://ai-writing.test');
      pool.intercept({ method: 'POST', path: '/task-one' }).reply(status, {});
      const retryBudget = fakeDownstreamRetryBudget();
      const { dispatcher, request } = createDispatchFixture(mockAgent, {
        dispatchAttempts: attempts.recorder,
        retryBudget: retryBudget.port,
      });

      await expect(
        dispatcher.dispatch('writing.task1.grade', gradeInput, context()),
      ).rejects.toBeInstanceOf(AppError);

      expect(request).toHaveBeenCalledTimes(1);
      expect(retryBudget.reserveRetry).not.toHaveBeenCalled();
      mockAgent.assertNoPendingInterceptors();
    },
  );

  it.each(['exhausted', 'unavailable'] as const)(
    'returns the original connection error when retry admission is %s',
    async (decision) => {
      const attempts = fakeDispatchAttempts();
      const refused = Object.assign(new Error('connection refused'), {
        code: 'ECONNREFUSED',
      });
      mockAgent
        .get('https://ai-writing.test')
        .intercept({ method: 'POST', path: '/task-one' })
        .replyWithError(refused);
      const retryBudget = fakeDownstreamRetryBudget(decision);
      const { dispatcher } = createDispatchFixture(mockAgent, {
        dispatchAttempts: attempts.recorder,
        retryBudget: retryBudget.port,
      });

      await expect(
        dispatcher.dispatch('writing.task1.grade', gradeInput, context()),
      ).rejects.toMatchObject({ code: 'AI_SERVICE_UNAVAILABLE' });

      expect(retryBudget.reserveRetry).toHaveBeenCalledTimes(1);
      mockAgent.assertNoPendingInterceptors();
    },
  );

  it('counts only breaker-admitted HTTP actions as downstream first attempts', async () => {
    const attempts = fakeDispatchAttempts();
    const httpClient = new DownstreamHttpClient(
      'https://ai-writing.test',
      mockAgent,
    );
    const request = jest.spyOn(httpClient, 'request').mockResolvedValue({
      status: 500,
      headers: {},
      body: {},
    });
    const retryBudget = fakeDownstreamRetryBudget();
    const circuitBreakers = trackCircuitBreakers(
      new DownstreamCircuitBreakers(),
    );
    const dispatcher = createHttpOperationDispatcher(
      httpClient,
      new FakeTokenIssuer(),
      [fakeGradeAdapter('/task-one')],
      attempts.recorder,
      undefined,
      retryBudget.port,
      () => 0,
      circuitBreakers,
    );

    for (let index = 0; index < 20; index += 1) {
      await dispatcher
        .dispatch('writing.task1.grade', gradeInput, {
          ...context(),
          requestId: `first-${index}`,
        })
        .catch(() => undefined);
    }
    for (let index = 0; index < 100; index += 1) {
      await dispatcher
        .dispatch('writing.task1.grade', gradeInput, {
          ...context(),
          requestId: `breaker-refused-${index}`,
        })
        .catch(() => undefined);
    }

    expect(request).toHaveBeenCalledTimes(20);
    expect(retryBudget.recordFirstAttempt).toHaveBeenCalledTimes(20);
    expect(await getMetrics()).toContain(
      'aihub_breaker_state{operation="writing.task1.grade"} 1',
    );
  });

  it('checks the breaker again after retry admission and stops before a second send', async () => {
    const attempts = fakeDispatchAttempts();
    const refused = Object.assign(new Error('connection refused'), {
      code: 'ECONNREFUSED',
    });
    mockAgent
      .get('https://ai-writing.test')
      .intercept({ method: 'POST', path: '/task-one' })
      .replyWithError(refused);
    const httpClient = new DownstreamHttpClient(
      'https://ai-writing.test',
      mockAgent,
    );
    const request = jest.spyOn(httpClient, 'request');
    const circuitBreakers = trackCircuitBreakers(
      new DownstreamCircuitBreakers(),
    );
    const retryBudget: DownstreamRetryBudgetPort = {
      isEnabled: () => true,
      expectedAttemptMs: () => 100,
      recordFirstAttempt: async () => true,
      async reserveRetry() {
        const failure = new AppError({
          code: 'AI_SERVICE_UNAVAILABLE',
          message: 'AI Service connection refused',
          retryable: true,
        });
        await Promise.all(
          Array.from({ length: 19 }, () =>
            circuitBreakers
              .execute('writing.task1.grade', async () => {
                throw failure;
              })
              .catch(() => undefined),
          ),
        );
        return 'admitted';
      },
    };
    const dispatcher = createHttpOperationDispatcher(
      httpClient,
      new FakeTokenIssuer(),
      [fakeGradeAdapter('/task-one')],
      attempts.recorder,
      undefined,
      retryBudget,
      () => 0,
      circuitBreakers,
    );
    const observeAttempt = jest.fn();

    await expect(
      dispatcher.dispatch(
        'writing.task1.grade',
        gradeInput,
        context(),
        observeAttempt,
      ),
    ).rejects.toMatchObject({
      code: 'AI_SERVICE_UNAVAILABLE',
    });

    expect(observeAttempt).toHaveBeenCalledTimes(1);
    expect(observeAttempt).toHaveBeenCalledWith({
      operation: 'writing.task1.grade',
      outcome: 'downstream_error',
      downstreamMs: expect.any(Number) as number,
    });
    expect(request).toHaveBeenCalledTimes(1);
    expect(await getMetrics()).toContain(
      'aihub_breaker_state{operation="writing.task1.grade"} 1',
    );
    mockAgent.assertNoPendingInterceptors();
  });

  it('does not send an admitted retry after a retryable half-open probe reopens the breaker', async () => {
    jest.useFakeTimers();
    try {
      const operation = 'writing.task1.grade';
      const origin = 'https://ai-writing.test';
      const circuitBreakers = trackCircuitBreakers(
        new DownstreamCircuitBreakers(),
      );
      const failure = new AppError({
        code: 'AI_SERVICE_ERROR',
        message: 'upstream failure',
        retryable: true,
        downstreamStatus: 500,
      });
      for (let index = 0; index < 20; index += 1) {
        await circuitBreakers
          .execute(operation, async () => {
            throw failure;
          })
          .catch(() => undefined);
      }
      await jest.advanceTimersByTimeAsync(30_000);
      expect(await getMetrics()).toContain(
        'aihub_breaker_state{operation="writing.task1.grade"} 2',
      );

      mockAgent
        .get(origin)
        .intercept({ method: 'POST', path: '/task-one' })
        .reply(503, {}, { headers: { 'retry-after': '0' } });
      const httpClient = new DownstreamHttpClient(origin, mockAgent);
      const request = jest.spyOn(httpClient, 'request');
      const retryBudget = fakeDownstreamRetryBudget();
      const dispatcher = createHttpOperationDispatcher(
        httpClient,
        new FakeTokenIssuer(),
        [fakeGradeAdapter('/task-one')],
        noOpDispatchAttemptRecord,
        undefined,
        retryBudget.port,
        () => 0,
        circuitBreakers,
        (candidate) => candidate === operation,
      );

      await expect(
        dispatcher.dispatch(operation, gradeInput, context()),
      ).rejects.toMatchObject({ code: 'AI_SERVICE_UNAVAILABLE' });

      expect(retryBudget.reserveRetry).toHaveBeenCalledTimes(1);
      expect(request).toHaveBeenCalledTimes(1);
      expect(await getMetrics()).toContain(
        'aihub_breaker_state{operation="writing.task1.grade"} 1',
      );
      mockAgent.assertNoPendingInterceptors();
    } finally {
      jest.useRealTimers();
    }
  });

  it('stops after two pre-send connection retries', async () => {
    const attempts = fakeDispatchAttempts();
    const refused = Object.assign(new Error('connection refused'), {
      code: 'ECONNREFUSED',
    });
    const pool = mockAgent.get('https://ai-writing.test');
    pool
      .intercept({ method: 'POST', path: '/task-one' })
      .replyWithError(refused);
    pool
      .intercept({ method: 'POST', path: '/task-one' })
      .replyWithError(refused);
    pool
      .intercept({ method: 'POST', path: '/task-one' })
      .replyWithError(refused);
    const httpClient = new DownstreamHttpClient(
      'https://ai-writing.test',
      mockAgent,
    );
    const retryBudget = fakeDownstreamRetryBudget();
    const request = jest.spyOn(httpClient, 'request');
    const dispatcher = createHttpOperationDispatcher(
      httpClient,
      new FakeTokenIssuer(),
      [fakeGradeAdapter('/task-one')],
      attempts.recorder,
      undefined,
      retryBudget.port,
      () => 0,
    );

    await expect(
      dispatcher.dispatch('writing.task1.grade', gradeInput, context()),
    ).rejects.toMatchObject({ code: 'AI_SERVICE_UNAVAILABLE' });

    expect(request).toHaveBeenCalledTimes(3);
    expect(retryBudget.reserveRetry).toHaveBeenCalledTimes(2);
    mockAgent.assertNoPendingInterceptors();
  });

  it('does not retry a connection reset after the request may have been sent', async () => {
    const attempts = fakeDispatchAttempts();
    const reset = Object.assign(new Error('connection reset'), {
      code: 'ECONNRESET',
    });
    mockAgent
      .get('https://ai-writing.test')
      .intercept({ method: 'POST', path: '/task-one' })
      .replyWithError(reset);
    const retryBudget = fakeDownstreamRetryBudget();
    const { dispatcher, request } = createDispatchFixture(mockAgent, {
      dispatchAttempts: attempts.recorder,
      retryBudget: retryBudget.port,
    });

    await expect(
      dispatcher.dispatch('writing.task1.grade', gradeInput, context()),
    ).rejects.toMatchObject({ code: 'AI_SERVICE_UNAVAILABLE' });

    expect(request).toHaveBeenCalledTimes(1);
    expect(retryBudget.reserveRetry).not.toHaveBeenCalled();
    mockAgent.assertNoPendingInterceptors();
  });

  it('does not retry when Retry-After plus expected attempt time cannot fit the deadline', async () => {
    const attempts = fakeDispatchAttempts();
    mockAgent
      .get('https://ai-writing.test')
      .intercept({ method: 'POST', path: '/task-one' })
      .reply(503, {}, { headers: { 'retry-after': '1' } });
    const retryBudget = fakeDownstreamRetryBudget();
    const { dispatcher, request } = createDispatchFixture(mockAgent, {
      dispatchAttempts: attempts.recorder,
      retryBudget: retryBudget.port,
    });

    await expect(
      dispatcher.dispatch('writing.task1.grade', gradeInput, context(1_050)),
    ).rejects.toMatchObject({
      code: 'AI_SERVICE_ERROR',
      downstreamStatus: 503,
      retryAfterMs: 1_000,
    });

    expect(request).toHaveBeenCalledTimes(1);
    expect(retryBudget.reserveRetry).not.toHaveBeenCalled();
    mockAgent.assertNoPendingInterceptors();
  });

  it('cancels a retry backoff when the caller disconnects', async () => {
    const attempts = fakeDispatchAttempts();
    const refused = Object.assign(new Error('connection refused'), {
      code: 'ECONNREFUSED',
    });
    mockAgent
      .get('https://ai-writing.test')
      .intercept({ method: 'POST', path: '/task-one' })
      .replyWithError(refused);
    const httpClient = new DownstreamHttpClient(
      'https://ai-writing.test',
      mockAgent,
    );
    const controller = new AbortController();
    let signalReservation: (() => void) | undefined;
    const reservationAttempted = new Promise<void>((resolve) => {
      signalReservation = resolve;
    });
    const retryBudget = fakeDownstreamRetryBudget();
    retryBudget.reserveRetry.mockImplementation(async () => {
      signalReservation?.();
      return 'admitted';
    });
    const request = jest.spyOn(httpClient, 'request');
    const dispatcher = createHttpOperationDispatcher(
      httpClient,
      new FakeTokenIssuer(),
      [fakeGradeAdapter('/task-one')],
      attempts.recorder,
      undefined,
      retryBudget.port,
      () => 1,
    );
    const dispatch = dispatcher.dispatch(
      'writing.task1.grade',
      gradeInput,
      context(5_000, controller.signal),
    );

    await reservationAttempted;
    controller.abort();
    await expect(dispatch).rejects.toMatchObject({
      code: 'AI_SERVICE_UNAVAILABLE',
    });

    expect(request).toHaveBeenCalledTimes(1);
    mockAgent.assertNoPendingInterceptors();
  });
});
