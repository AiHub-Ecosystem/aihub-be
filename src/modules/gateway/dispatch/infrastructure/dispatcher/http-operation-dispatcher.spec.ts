import { AppError } from '@/common/errors/app-error';
import { AIHUB_ENVIRONMENT } from '@/common/request-context/aihub-environment';
import { createRequestContext } from '@/common/request-context/request-context.factory';
import type { SpeakingGradeJsonInput } from '@/contracts/speaking/grading';
import type { DownstreamAdapter } from '@/downstream/downstream-adapter';
import { speakingGradingJsonAdapter } from '@/downstream/speaking/speaking-grading-json.adapter';
import {
  DownstreamHttpClient,
  markNotDispatched,
} from '@/modules/gateway/dispatch/infrastructure/http/downstream-http.client';
import { DownstreamCircuitBreakers } from '@/modules/gateway/dispatch/infrastructure/protection/downstream-circuit-breakers';
import { noOpDispatchAttemptRecord } from '@/modules/metering/testing/no-op-dispatch-attempt-record';
import {
  loggerError,
  mockAgent,
  registerHttpOperationDispatcherHooks,
} from '../../../../../../test/support/gateway/http-operation-dispatcher.spec-hooks';
import {
  context,
  createDispatchFixture,
  downstreamMs,
  expectFailureLogLine,
  fakeDispatchAttempts,
  fakeDownstreamRetryBudget,
  fakeGradeAdapter,
  fakeSandboxBudget,
  gradeInput,
  gradeResponse,
  metricCount,
  readLogLine,
  sandboxContext,
} from '../../../../../../test/support/gateway/http-operation-dispatcher.spec-support';
import { createHttpOperationDispatcher } from '../../../../../../test/support/gateway/http-operation-dispatcher.testing';
describe('HttpOperationDispatcher', () => {
  registerHttpOperationDispatcherHooks();

  it('rejects an operation with no registered adapter instead of silently no-oping', async () => {
    const httpClient = new DownstreamHttpClient(
      'https://ai-writing.test',
      mockAgent,
    );
    const dispatcher = createHttpOperationDispatcher(
      httpClient,
      [],
      noOpDispatchAttemptRecord,
    );

    // No interceptor registered at all: if the dispatcher tried to reach the
    // network for the unconfigured operation, `disableNetConnect` would
    // surface that as a network error rather than this config error.
    await expect(
      dispatcher.dispatch('writing.task1.grade', gradeInput, context()),
    ).rejects.toMatchObject({ code: 'INTERNAL_ERROR', httpStatus: 500 });
    expect(loggerError).not.toHaveBeenCalled();
  });

  it('rejects duplicate adapter operations during construction', () => {
    const httpClient = new DownstreamHttpClient(
      'https://ai-writing.test',
      mockAgent,
    );

    expect(() =>
      createHttpOperationDispatcher(
        httpClient,
        [fakeGradeAdapter('/first'), fakeGradeAdapter('/second')],
        noOpDispatchAttemptRecord,
      ),
    ).toThrow('Duplicate downstream adapter registration');
  });

  it('maps a downstream 5xx to a retryable unified error', async () => {
    const attempts = fakeDispatchAttempts();
    mockAgent
      .get('https://ai-writing.test')
      .intercept({ method: 'POST', path: '/task-one' })
      .reply(503, {});
    const { dispatcher } = createDispatchFixture(mockAgent, {
      dispatchAttempts: attempts.recorder,
    });
    const cancellationsBefore = await metricCount(
      'aihub_dispatch_cancelled_by_deadline_total',
    );

    await expect(
      dispatcher.dispatch('writing.task1.grade', gradeInput, context()),
    ).rejects.toMatchObject({ code: 'AI_SERVICE_ERROR', retryable: true });

    const logLine = readLogLine(loggerError);
    expectFailureLogLine(logLine, {
      event: 'downstream_failed',
      request_id: 'req_01J8QK3M7XW2P5NRTVA9BCDEFG',
      operation: 'writing.task1.grade',
      ai_service: 'ai-writing',
      private_endpoint: '/task-one',
      downstream_status: 503,
      downstream_error_code: null,
      downstream_message: null,
      error_code: 'AI_SERVICE_ERROR',
      message: 'downstream status 503',
    });
    expect(downstreamMs(logLine)).toBeGreaterThanOrEqual(0);
    expect(attempts.outcomes).toEqual([
      { attemptId: 'attempt-1', outcome: 'response_received' },
    ]);
    expect(attempts.starts[0]).toMatchObject({
      requestId: 'req_01J8QK3M7XW2P5NRTVA9BCDEFG',
      organizationId: 'org_test',
      operation: 'writing.task1.grade',
      environment: 'production',
      operationTimeoutMs: 5_000,
    });
    expect(
      await metricCount('aihub_dispatch_cancelled_by_deadline_total'),
    ).toBe(cancellationsBefore);
  });

  it('draws on the AI Service Dispatch Fair Share of the context Organization and Environment', async () => {
    mockAgent
      .get('https://ai-writing.test')
      .intercept({ method: 'POST', path: '/task-one' })
      .reply(503, {});
    const { dispatcher, request } = createDispatchFixture(mockAgent, {
      dispatchAttempts: fakeDispatchAttempts().recorder,
    });

    await dispatcher
      .dispatch('writing.task1.grade', gradeInput, {
        ...context(),
        environment: 'production',
      })
      .catch(() => undefined);

    expect(request).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        organizationId: 'org_test',
        environment: 'production',
      }),
    );
  });

  it('reports a fair-share refusal as never dispatched', async () => {
    const attempts = fakeDispatchAttempts();
    const httpClient = new DownstreamHttpClient(
      'https://ai-writing.test',
      mockAgent,
    );
    const refusal = markNotDispatched(
      new AppError({
        code: 'CONCURRENCY_LIMIT',
        message: 'Concurrency limit exceeded',
        retryable: true,
        diagnostic: 'dispatch:fair_share_exceeded',
      }),
    );
    jest.spyOn(httpClient, 'request').mockRejectedValue(refusal);
    const dispatcher = createHttpOperationDispatcher(
      httpClient,
      [fakeGradeAdapter('/task-one')],
      attempts.recorder,
    );

    await expect(
      dispatcher.dispatch('writing.task1.grade', gradeInput, context()),
    ).rejects.toBe(refusal);
    expect(attempts.outcomes).toEqual([
      { attemptId: 'attempt-1', outcome: 'not_dispatched' },
    ]);
  });

  it('records an open-breaker refusal as not_dispatched, releases the Sandbox reservation, and logs a local refusal', async () => {
    const breakers = new DownstreamCircuitBreakers();
    try {
      const outage = new AppError({
        code: 'AI_SERVICE_UNAVAILABLE',
        message: 'unavailable',
        retryable: true,
      });
      for (let index = 0; index < 20; index += 1) {
        await breakers
          .execute('writing.task1.grade', async () => {
            throw outage;
          })
          .catch(() => undefined);
      }

      const attempts = fakeDispatchAttempts();
      const sandboxBudget = fakeSandboxBudget();
      const httpClient = new DownstreamHttpClient(
        'https://ai-writing.test',
        mockAgent,
      );
      const request = jest.spyOn(httpClient, 'request');
      const dispatcher = createHttpOperationDispatcher(
        httpClient,
        [fakeGradeAdapter('/task-one')],
        attempts.recorder,
        sandboxBudget,
        undefined,
        () => 0.5,
        breakers,
      );

      await expect(
        dispatcher.dispatch(
          'writing.task1.grade',
          gradeInput,
          sandboxContext(),
        ),
      ).rejects.toMatchObject({
        code: 'AI_SERVICE_UNAVAILABLE',
        httpStatus: 503,
        retryable: true,
        diagnostic: 'ai_service:breaker_open',
      });

      expect(request).not.toHaveBeenCalled();
      expect(attempts.outcomes).toEqual([
        { attemptId: 'attempt-1', outcome: 'not_dispatched' },
      ]);
      expect(sandboxBudget.releaseCalls).toEqual([
        ['org_sandbox', 'req_01J8QK3M7XW2P5NRTVA9BCDEFG'],
      ]);
      const logLine = readLogLine(loggerError);
      expectFailureLogLine(logLine, {
        event: 'downstream_failed',
        request_id: 'req_01J8QK3M7XW2P5NRTVA9BCDEFG',
        operation: 'writing.task1.grade',
        ai_service: 'ai-writing',
        private_endpoint: '/task-one',
        downstream_status: null,
        downstream_error_code: null,
        downstream_message: null,
        error_code: 'AI_SERVICE_UNAVAILABLE',
        message: 'circuit breaker open; request not dispatched',
        reason: 'ai_service:breaker_open',
      });
    } finally {
      breakers.onApplicationShutdown();
    }
  });

  it('registers each proven pre-send retry as a separate attempt', async () => {
    const attempts = fakeDispatchAttempts();
    const sandboxBudget = fakeSandboxBudget();
    const refused = Object.assign(new Error('connection refused'), {
      code: 'ECONNREFUSED',
    });
    const pool = mockAgent.get('https://ai-writing.test');
    pool
      .intercept({ method: 'POST', path: '/task-one' })
      .replyWithError(refused);
    pool
      .intercept({ method: 'POST', path: '/task-one' })
      .reply(200, { ok: true });
    const httpClient = new DownstreamHttpClient(
      'https://ai-writing.test',
      mockAgent,
    );
    const request = jest.spyOn(httpClient, 'request');
    const retryBudget = fakeDownstreamRetryBudget();
    const dispatcher = createHttpOperationDispatcher(
      httpClient,
      [
        {
          ...fakeGradeAdapter('/task-one'),
          parseResponse: () => gradeResponse,
        },
      ],
      attempts.recorder,
      sandboxBudget,
      retryBudget.port,
      () => 1,
    );

    const timer = jest.spyOn(global, 'setTimeout');
    try {
      await expect(
        dispatcher.dispatch(
          'writing.task1.grade',
          gradeInput,
          sandboxContext(),
        ),
      ).resolves.toMatchObject({ data: gradeResponse });
      expect(timer.mock.calls.some((call) => call[1] === 200)).toBe(true);
    } finally {
      timer.mockRestore();
    }

    expect(retryBudget.recordFirstAttempt).toHaveBeenCalledTimes(1);
    expect(retryBudget.reserveRetry).toHaveBeenCalledTimes(1);
    expect(request).toHaveBeenCalledTimes(2);
    expect(request.mock.calls.map((call) => call[1].requestId)).toEqual([
      'req_01J8QK3M7XW2P5NRTVA9BCDEFG',
      'req_01J8QK3M7XW2P5NRTVA9BCDEFG',
    ]);
    expect(request.mock.calls[1]?.[1].signal).toBe(
      request.mock.calls[0]?.[1].signal,
    );
    expect(request.mock.calls[1]?.[1].deadlineMs).toBeLessThan(
      request.mock.calls[0]?.[1].deadlineMs ?? Number.POSITIVE_INFINITY,
    );
    expect(attempts.starts).toHaveLength(2);
    expect(attempts.starts.map(({ environment }) => environment)).toEqual([
      AIHUB_ENVIRONMENT.sandbox,
      AIHUB_ENVIRONMENT.sandbox,
    ]);
    expect(sandboxBudget.reserveCalls).toHaveLength(1);
    expect(attempts.outcomes).toEqual([
      { attemptId: 'attempt-1', outcome: 'not_dispatched' },
      { attemptId: 'attempt-2', outcome: 'response_received' },
    ]);
    mockAgent.assertNoPendingInterceptors();
  });

  it('reuses the same Speaking identity headers on a safe connection retry', async () => {
    const attempts = fakeDispatchAttempts();
    const refused = Object.assign(new Error('connection refused'), {
      code: 'ECONNREFUSED',
    });
    const identityHeaders = {
      'x-aihub-organization-id': 'org_context',
      'x-aihub-user-id': 'student-1',
      'x-aihub-user-identity-mode': 'declared_id',
    };
    const pool = mockAgent.get('https://ai-speaking.test');
    pool
      .intercept({
        method: 'POST',
        path: '/api/v1/speaking/grading-json',
        headers: identityHeaders,
      })
      .replyWithError(refused);
    pool
      .intercept({
        method: 'POST',
        path: '/api/v1/speaking/grading-json',
        headers: identityHeaders,
      })
      .reply(200, { ok: true });

    const httpClient = new DownstreamHttpClient(
      { 'ai-speaking': 'https://ai-speaking.test' },
      mockAgent,
    );
    const request = jest.spyOn(httpClient, 'request');
    const retryBudget = fakeDownstreamRetryBudget();
    const adapter: DownstreamAdapter<SpeakingGradeJsonInput, unknown> = {
      operation: 'speaking.grading-json',
      downstream: 'ai-speaking',
      buildRequest: (input, context) =>
        speakingGradingJsonAdapter.buildRequest(input, context),
      parseResponse: () => ({ ok: true }),
    };
    const dispatcher = createHttpOperationDispatcher(
      httpClient,
      [adapter],
      attempts.recorder,
      undefined,
      retryBudget.port,
      () => 1,
    );
    const context = createRequestContext({
      requestId: 'req_01J8QK3M7XW2P5NRTVA9BCDEFG',
      receivedAt: new Date(),
      deadlineMs: 5000,
      organizationId: 'org_context',
      userId: 'student-1',
      identityMode: 'declared_id',
      scopes: [],
    });

    await expect(
      dispatcher.dispatch(
        'speaking.grading-json',
        {
          audioUrl: 'https://s3.wispace.app/audio.wav',
          part: 1,
          questionId: 'q1',
        },
        context,
      ),
    ).resolves.toMatchObject({ data: { ok: true } });

    expect(request).toHaveBeenCalledTimes(2);
    expect(request.mock.calls[0]?.[0].headers).toEqual(identityHeaders);
    expect(request.mock.calls[1]?.[0].headers).toEqual(identityHeaders);
    expect(request.mock.calls[1]?.[0]).toBe(request.mock.calls[0]?.[0]);
    mockAgent.assertNoPendingInterceptors();
  });

  it.each([
    ['zero delay', '0'],
    ['IMF-fixdate', 'Sun, 06 Nov 1994 08:49:37 GMT'],
    ['obsolete RFC 850 date', 'Sunday, 06-Nov-94 08:49:37 GMT'],
    ['obsolete asctime date', 'Sun Nov  6 08:49:37 1994'],
  ])(
    'does not replay an unapproved 503 with %s Retry-After',
    async (_format, retryAfter) => {
      const attempts = fakeDispatchAttempts();
      const pool = mockAgent.get('https://ai-writing.test');
      pool.intercept({ method: 'POST', path: '/task-one' }).reply(
        503,
        {},
        {
          headers: { 'retry-after': retryAfter },
        },
      );
      const httpClient = new DownstreamHttpClient(
        'https://ai-writing.test',
        mockAgent,
      );
      const retryBudget = fakeDownstreamRetryBudget();
      const request = jest.spyOn(httpClient, 'request');
      const dispatcher = createHttpOperationDispatcher(
        httpClient,
        [
          {
            ...fakeGradeAdapter('/task-one'),
            parseResponse: () => gradeResponse,
          },
        ],
        attempts.recorder,
        undefined,
        retryBudget.port,
        () => 0,
      );

      await expect(
        dispatcher.dispatch('writing.task1.grade', gradeInput, context()),
      ).rejects.toMatchObject({
        code: 'AI_SERVICE_ERROR',
        downstreamStatus: 503,
        retryAfterMs: 0,
      });

      expect(request).toHaveBeenCalledTimes(1);
      expect(retryBudget.reserveRetry).not.toHaveBeenCalled();
      mockAgent.assertNoPendingInterceptors();
    },
  );

  it.each(['1.5', 'tomorrow', '99999999999999999999'])(
    'does not retry 503 with invalid Retry-After value %s',
    async (value) => {
      const attempts = fakeDispatchAttempts();
      mockAgent
        .get('https://ai-writing.test')
        .intercept({ method: 'POST', path: '/task-one' })
        .reply(503, {}, { headers: { 'retry-after': value } });
      const retryBudget = fakeDownstreamRetryBudget();
      const { dispatcher, request } = createDispatchFixture(mockAgent, {
        dispatchAttempts: attempts.recorder,
        retryBudget: retryBudget.port,
      });

      await expect(
        dispatcher.dispatch('writing.task1.grade', gradeInput, context()),
      ).rejects.toMatchObject({
        code: 'AI_SERVICE_ERROR',
        downstreamStatus: 503,
      });

      expect(request).toHaveBeenCalledTimes(1);
      expect(retryBudget.reserveRetry).not.toHaveBeenCalled();
      mockAgent.assertNoPendingInterceptors();
    },
  );
});
