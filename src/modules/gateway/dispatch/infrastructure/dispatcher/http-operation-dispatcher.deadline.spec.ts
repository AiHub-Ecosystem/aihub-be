import { AppError } from '@/common/errors/app-error';
import { createInternalErrorEnvelope } from '@/common/errors/error-envelope';
import type {
  GradeResponse,
  GradeTask1Request,
} from '@/contracts/writing/grading';
import type { DownstreamAdapter } from '@/downstream/downstream-adapter';
import { DownstreamHttpClient } from '@/modules/gateway/dispatch/infrastructure/http/downstream-http.client';
import { noOpDispatchAttemptRecord } from '@/modules/metering/testing/no-op-dispatch-attempt-record';
import {
  mockAgent,
  registerHttpOperationDispatcherHooks,
} from '../../../../../../test/support/gateway/http-operation-dispatcher.spec-hooks';
import {
  FakeTokenIssuer,
  context,
  createDispatchFixture,
  fakeDispatchAttempts,
  fakeGradeAdapter,
  fakeSandboxBudget,
  gradeInput,
  gradeResponse,
  metricCount,
  rejectWhenAborted,
  sandboxContext,
} from '../../../../../../test/support/gateway/http-operation-dispatcher.spec-support';
import { createHttpOperationDispatcher } from '../../../../../../test/support/gateway/http-operation-dispatcher.testing';
describe('HttpOperationDispatcher', () => {
  registerHttpOperationDispatcherHooks();

  it('fails closed and releases sandbox quota when the durable record cannot be created', async () => {
    const attempts = fakeDispatchAttempts();
    attempts.recorder.beginAttempt = jest
      .fn()
      .mockRejectedValue(new Error('database unavailable'));
    const budget = fakeSandboxBudget();
    const { dispatcher, request } = createDispatchFixture(mockAgent, {
      dispatchAttempts: attempts.recorder,
      sandboxBudget: budget,
    });

    const requestContext = sandboxContext();
    const error = await dispatcher
      .dispatch('writing.task1.grade', gradeInput, requestContext)
      .then(
        () => undefined,
        (reason: unknown) => reason,
      );
    expect(error).toBeInstanceOf(AppError);
    expect((error as AppError).toEnvelope(requestContext.requestId)).toEqual(
      createInternalErrorEnvelope(requestContext.requestId),
    );
    expect(request).not.toHaveBeenCalled();
    expect(budget.releaseCalls).toEqual([
      ['org_sandbox', requestContext.requestId],
    ]);
  });

  it('records a pre-send timeout if the durable write outlasts the operation deadline', async () => {
    const attempts = fakeDispatchAttempts();
    attempts.recorder.beginAttempt = jest.fn(async () => {
      // real-timer-ok: the test measures the real operation deadline around a durable write
      await new Promise((resolve) => setTimeout(resolve, 150));
      return 'attempt-test';
    });
    const { dispatcher, request } = createDispatchFixture(mockAgent, {
      dispatchAttempts: attempts.recorder,
    });
    const cancellationsBefore = await metricCount(
      'aihub_dispatch_cancelled_by_deadline_total',
    );

    await expect(
      dispatcher.dispatch('writing.task1.grade', gradeInput, context(100)),
    ).rejects.toMatchObject({ code: 'AI_SERVICE_TIMEOUT' });
    expect(request).not.toHaveBeenCalled();
    expect(attempts.outcomes).toEqual([
      { attemptId: 'attempt-test', outcome: 'not_dispatched' },
    ]);
    expect(
      await metricCount('aihub_dispatch_cancelled_by_deadline_total'),
    ).toBe(cancellationsBefore);
  });

  it('recomputes the outbound timeout after persisting dispatch evidence', async () => {
    const attempts = fakeDispatchAttempts();
    attempts.recorder.beginAttempt = jest.fn(async () => {
      // real-timer-ok: the test measures the real operation deadline around a durable write
      await new Promise((resolve) => setTimeout(resolve, 100));
      return 'attempt-test';
    });
    const httpClient = new DownstreamHttpClient(
      'https://ai-writing.test',
      mockAgent,
    );
    let sentDeadlineHeader: string | undefined;
    mockAgent
      .get('https://ai-writing.test')
      .intercept({
        method: 'POST',
        path: '/task-one',
        headers: (headers) => {
          sentDeadlineHeader = headers['x-request-deadline'];
          const value = Number(sentDeadlineHeader);
          return Number.isInteger(value) && value > 0 && value < 950;
        },
      })
      .reply(200, { ok: true });
    const send = httpClient.request.bind(httpClient);
    const request = jest.spyOn(httpClient, 'request').mockImplementation(send);
    const histogramBefore = await metricCount(
      'aihub_dispatch_deadline_ms_remaining_count',
    );
    const adapter: DownstreamAdapter<GradeTask1Request, GradeResponse> = {
      ...fakeGradeAdapter('/task-one'),
      parseResponse: () => gradeResponse,
    };
    const dispatcher = createHttpOperationDispatcher(
      httpClient,
      new FakeTokenIssuer(),
      [adapter],
      attempts.recorder,
    );

    await expect(
      dispatcher.dispatch('writing.task1.grade', gradeInput, context(1_000)),
    ).resolves.toMatchObject({ data: { overall_band: 7 } });

    const deadlineMs = request.mock.calls[0]?.[1].deadlineMs;
    expect(deadlineMs).toBeGreaterThan(0);
    expect(deadlineMs).toBeLessThan(950);
    expect(Number(sentDeadlineHeader)).toBe(deadlineMs);
    expect(
      await metricCount('aihub_dispatch_deadline_ms_remaining_count'),
    ).toBe(histogramBefore + 1);
  });

  it('counts an in-flight call aborted by the work deadline', async () => {
    const attempts = fakeDispatchAttempts();
    const httpClient = new DownstreamHttpClient(
      'https://ai-writing.test',
      mockAgent,
    );
    jest
      .spyOn(httpClient, 'request')
      .mockImplementation((_request, options) =>
        rejectWhenAborted(options.signal),
      );
    const dispatcher = createHttpOperationDispatcher(
      httpClient,
      new FakeTokenIssuer(),
      [fakeGradeAdapter('/task-one')],
      attempts.recorder,
    );
    const before = await metricCount(
      'aihub_dispatch_cancelled_by_deadline_total',
    );
    const observeAttempt = jest.fn();

    await expect(
      dispatcher.dispatch(
        'writing.task1.grade',
        gradeInput,
        context(100),
        observeAttempt,
      ),
    ).rejects.toMatchObject({ code: 'AI_SERVICE_TIMEOUT' });

    expect(observeAttempt).toHaveBeenCalledTimes(1);
    expect(observeAttempt).toHaveBeenCalledWith({
      operation: 'writing.task1.grade',
      outcome: 'downstream_error',
      downstreamMs: expect.any(Number) as number,
    });
    expect(
      await metricCount('aihub_dispatch_cancelled_by_deadline_total'),
    ).toBe(before + 1);
    expect(attempts.outcomes).toEqual([
      { attemptId: 'attempt-1', outcome: 'outcome_unknown' },
    ]);
  });

  it('does not count a caller disconnect as a deadline cancellation', async () => {
    const attempts = fakeDispatchAttempts();
    const abort = new AbortController();
    let startedRequest!: () => void;
    const requestStarted = new Promise<void>((resolve) => {
      startedRequest = resolve;
    });
    const httpClient = new DownstreamHttpClient(
      'https://ai-writing.test',
      mockAgent,
    );
    jest
      .spyOn(httpClient, 'request')
      .mockImplementation((_request, options) => {
        startedRequest();
        return rejectWhenAborted(options.signal);
      });
    const dispatcher = createHttpOperationDispatcher(
      httpClient,
      new FakeTokenIssuer(),
      [fakeGradeAdapter('/task-one')],
      attempts.recorder,
    );
    const before = await metricCount(
      'aihub_dispatch_cancelled_by_deadline_total',
    );
    const pending = dispatcher.dispatch(
      'writing.task1.grade',
      gradeInput,
      context(5_000, abort.signal),
    );
    await requestStarted;
    abort.abort();

    await expect(pending).rejects.toMatchObject({ code: 'AI_SERVICE_TIMEOUT' });

    expect(
      await metricCount('aihub_dispatch_cancelled_by_deadline_total'),
    ).toBe(before);
  });

  it('does not count a deadline abort after a downstream error response', async () => {
    const attempts = fakeDispatchAttempts();
    const httpClient = new DownstreamHttpClient(
      'https://ai-writing.test',
      mockAgent,
    );
    jest
      .spyOn(httpClient, 'request')
      .mockImplementation((_request, options) => {
        options.onResponseReceived?.(503);
        return rejectWhenAborted(options.signal);
      });
    const dispatcher = createHttpOperationDispatcher(
      httpClient,
      new FakeTokenIssuer(),
      [fakeGradeAdapter('/task-one')],
      attempts.recorder,
    );
    const before = await metricCount(
      'aihub_dispatch_cancelled_by_deadline_total',
    );

    await expect(
      dispatcher.dispatch('writing.task1.grade', gradeInput, context(100)),
    ).rejects.toMatchObject({ code: 'AI_SERVICE_TIMEOUT' });

    expect(
      await metricCount('aihub_dispatch_cancelled_by_deadline_total'),
    ).toBe(before);
    expect(attempts.outcomes).toEqual([
      { attemptId: 'attempt-1', outcome: 'response_received' },
    ]);
  });

  it('keeps a downstream success when recording its known outcome fails', async () => {
    const attempts = fakeDispatchAttempts();
    const recordOutcome = jest
      .fn()
      .mockRejectedValue(new Error('database unavailable'));
    attempts.recorder.recordOutcome = recordOutcome;
    mockAgent
      .get('https://ai-writing.test')
      .intercept({ method: 'POST', path: '/task-one' })
      .reply(200, { ok: true });
    const successfulAdapter: DownstreamAdapter<
      GradeTask1Request,
      GradeResponse
    > = {
      operation: 'writing.task1.grade',
      downstream: 'ai-writing',
      buildRequest: (input) => ({
        method: 'POST',
        path: '/task-one',
        body: input,
      }),
      parseResponse: () => gradeResponse,
    };
    const dispatcher = createHttpOperationDispatcher(
      new DownstreamHttpClient('https://ai-writing.test', mockAgent),
      new FakeTokenIssuer(),
      [successfulAdapter],
      attempts.recorder,
    );

    await expect(
      dispatcher.dispatch('writing.task1.grade', gradeInput, context()),
    ).resolves.toMatchObject({ data: { overall_band: 7 } });
    expect(recordOutcome.mock.calls).toContainEqual([
      'org_test',
      'attempt-1',
      'response_received',
    ]);
  });

  it('releases a reservation when local downstream configuration proves the request was not sent', async () => {
    const attempts = fakeDispatchAttempts();
    const budget = fakeSandboxBudget();
    const httpClient = new DownstreamHttpClient('', mockAgent);
    const dispatcher = createHttpOperationDispatcher(
      httpClient,
      new FakeTokenIssuer(),
      [fakeGradeAdapter('/task-one')],
      attempts.recorder,
      budget,
    );

    await expect(
      dispatcher.dispatch('writing.task1.grade', gradeInput, sandboxContext()),
    ).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });

    expect(budget.reserveCalls).toEqual([
      {
        organizationId: 'org_sandbox',
        requestId: 'req_01J8QK3M7XW2P5NRTVA9BCDEFG',
      },
    ]);
    expect(budget.releaseCalls).toEqual([
      ['org_sandbox', 'req_01J8QK3M7XW2P5NRTVA9BCDEFG'],
    ]);
    expect(attempts.outcomes).toEqual([
      { attemptId: 'attempt-1', outcome: 'not_dispatched' },
    ]);
  });

  it('does not reserve quota when the request is already aborted', async () => {
    const abort = new AbortController();
    abort.abort();
    const budget = fakeSandboxBudget();
    const { dispatcher, request } = createDispatchFixture(mockAgent, {
      dispatchAttempts: noOpDispatchAttemptRecord,
      sandboxBudget: budget,
    });

    await expect(
      dispatcher.dispatch(
        'writing.task1.grade',
        gradeInput,
        sandboxContext(abort.signal),
      ),
    ).rejects.toMatchObject({ code: 'AI_SERVICE_TIMEOUT' });

    expect(budget.reserveCalls).toEqual([]);
    expect(request).not.toHaveBeenCalled();
    expect(budget.releaseCalls).toEqual([]);
  });

  it('releases quota when the request aborts while admission is pending', async () => {
    const abort = new AbortController();
    const budget = fakeSandboxBudget();
    jest.spyOn(budget, 'reserve').mockImplementation(async (input) => {
      budget.reserveCalls.push(input);
      abort.abort();
      return true;
    });
    const { dispatcher, request } = createDispatchFixture(mockAgent, {
      dispatchAttempts: noOpDispatchAttemptRecord,
      sandboxBudget: budget,
    });

    await expect(
      dispatcher.dispatch(
        'writing.task1.grade',
        gradeInput,
        sandboxContext(abort.signal),
      ),
    ).rejects.toMatchObject({ code: 'AI_SERVICE_TIMEOUT' });

    expect(request).not.toHaveBeenCalled();
    expect(budget.releaseCalls).toEqual([
      ['org_sandbox', 'req_01J8QK3M7XW2P5NRTVA9BCDEFG'],
    ]);
  });

  it('consumes a reservation when a downstream response proves dispatch occurred', async () => {
    const budget = fakeSandboxBudget();
    mockAgent
      .get('https://ai-writing.test')
      .intercept({ method: 'POST', path: '/task-one' })
      .reply(503, {});
    const { dispatcher } = createDispatchFixture(mockAgent, {
      dispatchAttempts: noOpDispatchAttemptRecord,
      sandboxBudget: budget,
    });

    await expect(
      dispatcher.dispatch('writing.task1.grade', gradeInput, sandboxContext()),
    ).rejects.toMatchObject({ code: 'AI_SERVICE_ERROR' });

    expect(budget.releaseCalls).toEqual([]);
  });

  it('fails before calling downstream when durable monthly admission denies a reservation', async () => {
    const budget = fakeSandboxBudget(false);
    const { dispatcher, request } = createDispatchFixture(mockAgent, {
      dispatchAttempts: noOpDispatchAttemptRecord,
      sandboxBudget: budget,
    });

    await expect(
      dispatcher.dispatch('writing.task1.grade', gradeInput, sandboxContext()),
    ).rejects.toMatchObject({ code: 'QUOTA_EXCEEDED', httpStatus: 429 });

    expect(request).not.toHaveBeenCalled();
    expect(budget.releaseCalls).toEqual([]);
  });
});
