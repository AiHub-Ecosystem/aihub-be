import { AppError } from '@/common/errors/app-error';
import { getMetrics } from '@/common/observability/metrics/metrics';
import { DownstreamHttpClient } from '@/modules/gateway/dispatch/infrastructure/http/downstream-http.client';
import { noOpDispatchAttemptRecord } from '@/modules/metering/testing/no-op-dispatch-attempt-record';
import {
  loggerError,
  mockAgent,
  registerHttpOperationDispatcherHooks,
} from '../../../../../../test/support/gateway/http-operation-dispatcher.spec-hooks';
import {
  FakeTokenIssuer,
  context,
  createDispatchFixture,
  downstreamMs,
  expectFailureLogLine,
  fakeDispatchAttempts,
  fakeGradeAdapter,
  gradeInput,
  metricCount,
  readLogLine,
} from '../../../../../../test/support/gateway/http-operation-dispatcher.spec-support';
import { createHttpOperationDispatcher } from '../../../../../../test/support/gateway/http-operation-dispatcher.testing';
describe('HttpOperationDispatcher', () => {
  registerHttpOperationDispatcherHooks();

  it('maps a downstream 429 to the throttled error, not the client rate-limit error', async () => {
    mockAgent
      .get('https://ai-writing.test')
      .intercept({ method: 'POST', path: '/task-one' })
      .reply(429, {});
    const { dispatcher } = createDispatchFixture(mockAgent, {
      dispatchAttempts: noOpDispatchAttemptRecord,
    });

    await expect(
      dispatcher.dispatch('writing.task1.grade', gradeInput, context()),
    ).rejects.toMatchObject({ code: 'AI_SERVICE_THROTTLED', httpStatus: 503 });

    const logLine = readLogLine(loggerError);
    expectFailureLogLine(logLine, {
      event: 'downstream_failed',
      request_id: 'req_01J8QK3M7XW2P5NRTVA9BCDEFG',
      operation: 'writing.task1.grade',
      ai_service: 'ai-writing',
      private_endpoint: '/task-one',
      downstream_status: 429,
      downstream_error_code: null,
      downstream_message: null,
      error_code: 'AI_SERVICE_THROTTLED',
      message: 'downstream status 429',
    });
    expect(downstreamMs(logLine)).toBeGreaterThanOrEqual(0);
  });

  function dispatchAfterThrottle(headers: Record<string, string>) {
    mockAgent
      .get('https://ai-writing.test')
      .intercept({ method: 'POST', path: '/task-one' })
      .reply(429, {}, { headers });
    const { dispatcher } = createDispatchFixture(mockAgent, {
      dispatchAttempts: noOpDispatchAttemptRecord,
    });
    return dispatcher.dispatch('writing.task1.grade', gradeInput, context());
  }

  it('carries the provider Retry-After on a downstream 429 without retrying it', async () => {
    await expect(
      dispatchAfterThrottle({ 'retry-after': '5' }),
    ).rejects.toMatchObject({
      code: 'AI_SERVICE_THROTTLED',
      retryAfterMs: 5_000,
    });
  });

  it.each(['soon', '-3', ''])(
    'drops an unusable Retry-After %p on a downstream 429',
    async (value) => {
      const failure = await dispatchAfterThrottle({
        'retry-after': value,
      }).catch((error: unknown) => error);

      expect(failure).toMatchObject({ code: 'AI_SERVICE_THROTTLED' });
      expect(failure).not.toHaveProperty('retryAfterMs', expect.any(Number));
    },
  );

  async function dispatchAfterDownstreamStatus(status: number) {
    mockAgent
      .get('https://ai-writing.test')
      .intercept({ method: 'POST', path: '/task-one' })
      .reply(status, {});
    const { dispatcher } = createDispatchFixture(mockAgent, {
      dispatchAttempts: noOpDispatchAttemptRecord,
    });
    return dispatcher.dispatch('writing.task1.grade', gradeInput, context());
  }

  async function credentialFailureCount(): Promise<number> {
    const prefix =
      'aihub_downstream_credential_failures_total{operation="writing.task1.grade",downstream="ai-writing"} ';
    const line = (await getMetrics())
      .split('\n')
      .find((candidate) => candidate.startsWith(prefix));
    return Number(line?.slice(prefix.length) ?? 0);
  }

  // The AI Service rejecting AIHUB's own credential is an AIHUB fault, not the
  // customer's input (#845). The customer sees the same unavailable answer a
  // connection failure gives; only the log and the counter say why.
  it.each([401, 403])(
    'maps a downstream %i to a retryable unavailable error and records a credential rejection',
    async (status) => {
      const before = await credentialFailureCount();

      await expect(dispatchAfterDownstreamStatus(status)).rejects.toMatchObject(
        {
          code: 'AI_SERVICE_UNAVAILABLE',
          httpStatus: 503,
          retryable: true,
          downstreamStatus: status,
        },
      );

      expectFailureLogLine(readLogLine(loggerError), {
        event: 'downstream_credential_rejected',
        request_id: 'req_01J8QK3M7XW2P5NRTVA9BCDEFG',
        operation: 'writing.task1.grade',
        ai_service: 'ai-writing',
        private_endpoint: '/task-one',
        downstream_status: status,
        downstream_error_code: null,
        downstream_message: null,
        error_code: 'AI_SERVICE_UNAVAILABLE',
        message: `downstream status ${status}`,
      });
      expect(await credentialFailureCount()).toBe(before + 1);
    },
  );

  it.each([408, 425])(
    'maps a downstream %i to a retryable error and records no credential rejection',
    async (status) => {
      const before = await credentialFailureCount();

      await expect(dispatchAfterDownstreamStatus(status)).rejects.toMatchObject(
        {
          code: 'AI_SERVICE_ERROR',
          httpStatus: 502,
          retryable: true,
          downstreamStatus: status,
        },
      );

      expect(readLogLine(loggerError)['event']).toBe('downstream_failed');
      expect(await credentialFailureCount()).toBe(before);
    },
  );

  it.each([400, 404, 413, 415, 422])(
    'keeps a downstream %i a non-retryable error',
    async (status) => {
      await expect(dispatchAfterDownstreamStatus(status)).rejects.toMatchObject(
        {
          code: 'AI_SERVICE_ERROR',
          httpStatus: 502,
          retryable: false,
          downstreamStatus: status,
        },
      );
    },
  );

  it('logs an aborted downstream request as a timeout without a response status', async () => {
    const originalError = new AppError({
      code: 'AI_SERVICE_TIMEOUT',
      message: 'AI service request timed out',
      retryable: true,
      cause: new Error('private timeout cause'),
    });
    const httpClient = new DownstreamHttpClient(
      'https://ai-writing.test',
      mockAgent,
    );
    jest.spyOn(httpClient, 'request').mockRejectedValue(originalError);
    const dispatcher = createHttpOperationDispatcher(
      httpClient,
      new FakeTokenIssuer(),
      [fakeGradeAdapter('/task-one')],
      noOpDispatchAttemptRecord,
    );

    await expect(
      dispatcher.dispatch('writing.task1.grade', gradeInput, context()),
    ).rejects.toBe(originalError);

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
      error_code: 'AI_SERVICE_TIMEOUT',
      message: 'downstream timed out',
    });
    expect(downstreamMs(logLine)).toBeGreaterThanOrEqual(0);
  });

  it('logs a transport failure as unavailable without leaking its cause', async () => {
    const attempts = fakeDispatchAttempts();
    const transportMarker = 'private transport failure marker';
    mockAgent
      .get('https://ai-writing.test')
      .intercept({ method: 'POST', path: '/task-one' })
      .replyWithError(new Error(transportMarker));
    const { dispatcher } = createDispatchFixture(mockAgent, {
      dispatchAttempts: attempts.recorder,
    });
    const cancellationsBefore = await metricCount(
      'aihub_dispatch_cancelled_by_deadline_total',
    );

    await expect(
      dispatcher.dispatch('writing.task1.grade', gradeInput, context()),
    ).rejects.toMatchObject({
      code: 'AI_SERVICE_UNAVAILABLE',
      httpStatus: 503,
    });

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
      message: 'downstream unreachable',
    });
    expect(JSON.stringify(logLine)).not.toContain(transportMarker);
    expect(downstreamMs(logLine)).toBeGreaterThanOrEqual(0);
    expect(attempts.outcomes).toEqual([
      { attemptId: 'attempt-1', outcome: 'outcome_unknown' },
    ]);
    expect(
      await metricCount('aihub_dispatch_cancelled_by_deadline_total'),
    ).toBe(cancellationsBefore);
  });

  it('records a received HTTP response when its body cannot be parsed', async () => {
    const attempts = fakeDispatchAttempts();
    mockAgent
      .get('https://ai-writing.test')
      .intercept({ method: 'POST', path: '/task-one' })
      .reply(200, 'not-json');
    const { dispatcher } = createDispatchFixture(mockAgent, {
      dispatchAttempts: attempts.recorder,
    });

    await expect(
      dispatcher.dispatch('writing.task1.grade', gradeInput, context()),
    ).rejects.toMatchObject({ code: 'AI_SERVICE_CONTRACT_VIOLATION' });

    expect(attempts.outcomes).toEqual([
      { attemptId: 'attempt-1', outcome: 'response_received' },
    ]);
    expect(readLogLine(loggerError)).toMatchObject({
      downstream_status: 200,
      error_code: 'AI_SERVICE_CONTRACT_VIOLATION',
    });
  });

  it('logs an adapter contract violation once without serializing request, token, or response content', async () => {
    const essayMarker = 'private essay marker';
    const tokenMarker = 'private internal token marker';
    const responseMarker = 'private raw response marker';
    const originalError = new AppError({
      code: 'AI_SERVICE_CONTRACT_VIOLATION',
      message: 'AI service returned an unexpected response shape',
      retryable: false,
      cause: new Error(
        `unexpected criterion contains ${responseMarker} and ${essayMarker}`,
      ),
    });
    mockAgent
      .get('https://ai-writing.test')
      .intercept({ method: 'POST', path: '/grade' })
      .reply(200, { unexpected: responseMarker });
    const httpClient = new DownstreamHttpClient(
      'https://ai-writing.test',
      mockAgent,
    );
    const dispatcher = createHttpOperationDispatcher(
      httpClient,
      new FakeTokenIssuer(tokenMarker),
      [fakeGradeAdapter('/grade', originalError)],
      noOpDispatchAttemptRecord,
    );

    await expect(
      dispatcher.dispatch(
        'writing.task1.grade',
        {
          question: 'question marker',
          chart_type: 'Bar Chart',
          essay: essayMarker,
          image_url: 'https://example.com/chart.png',
        },
        context(),
      ),
    ).rejects.toBe(originalError);

    const logLine = readLogLine(loggerError);
    expectFailureLogLine(logLine, {
      event: 'downstream_failed',
      request_id: 'req_01J8QK3M7XW2P5NRTVA9BCDEFG',
      operation: 'writing.task1.grade',
      ai_service: 'ai-writing',
      private_endpoint: '/grade',
      downstream_status: 200,
      downstream_error_code: null,
      downstream_message: null,
      error_code: 'AI_SERVICE_CONTRACT_VIOLATION',
      message: 'downstream response failed contract validation',
    });
    expect(JSON.stringify(logLine)).not.toContain(essayMarker);
    expect(JSON.stringify(logLine)).not.toContain(tokenMarker);
    expect(JSON.stringify(logLine)).not.toContain(responseMarker);
    expect(downstreamMs(logLine)).toBeGreaterThanOrEqual(0);
  });

  describe('a contract violation that carries a diagnostic', () => {
    async function dispatchViolation(
      error: AppError,
    ): Promise<Record<string, unknown>> {
      mockAgent
        .get('https://ai-writing.test')
        .intercept({ method: 'POST', path: '/grade' })
        .reply(200, { unexpected: true });
      const dispatcher = createHttpOperationDispatcher(
        new DownstreamHttpClient('https://ai-writing.test', mockAgent),
        new FakeTokenIssuer('token'),
        [fakeGradeAdapter('/grade', error)],
        noOpDispatchAttemptRecord,
      );

      await expect(
        dispatcher.dispatch(
          'writing.task1.grade',
          {
            question: 'question marker',
            chart_type: 'Bar Chart',
            essay: 'essay marker',
            image_url: 'https://example.com/chart.png',
          },
          context(),
        ),
      ).rejects.toBe(error);
      return readLogLine(loggerError);
    }

    it('logs it as the reason, and still never logs the cause', async () => {
      const causeMarker = 'private cause marker';
      const logLine = await dispatchViolation(
        new AppError({
          code: 'AI_SERVICE_CONTRACT_VIOLATION',
          message: 'AI service returned an unexpected response shape',
          retryable: false,
          diagnostic:
            '/pronunciation_detail/words/3/syllables/1/predicted_stress (Integer)',
          cause: new Error(`contains ${causeMarker}`),
        }),
      );

      expect(logLine).toMatchObject({
        error_code: 'AI_SERVICE_CONTRACT_VIOLATION',
        reason:
          '/pronunciation_detail/words/3/syllables/1/predicted_stress (Integer)',
      });
      expect(JSON.stringify(logLine)).not.toContain(causeMarker);
    });

    it('caps the reason, so an adapter cannot flood the log', async () => {
      const logLine = await dispatchViolation(
        new AppError({
          code: 'AI_SERVICE_CONTRACT_VIOLATION',
          message: 'AI service returned an unexpected response shape',
          retryable: false,
          diagnostic: 'x'.repeat(5_000),
        }),
      );

      expect(logLine['reason']).toHaveLength(400);
    });

    it('omits the reason when the error carries none', async () => {
      const logLine = await dispatchViolation(
        new AppError({
          code: 'AI_SERVICE_CONTRACT_VIOLATION',
          message: 'AI service returned an unexpected response shape',
          retryable: false,
        }),
      );

      expect(logLine).not.toHaveProperty('reason');
    });
  });
});
