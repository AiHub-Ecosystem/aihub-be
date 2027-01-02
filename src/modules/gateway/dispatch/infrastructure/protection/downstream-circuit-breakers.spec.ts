import { createServer } from 'node:http';

import { AppError } from '@/common/errors/app-error';
import { getMetrics } from '@/common/observability/metrics/metrics';
import { isDefinitelyNotDispatched } from '@/modules/gateway/dispatch/infrastructure/http/downstream-http-errors';
import { DownstreamHttpClient } from '@/modules/gateway/dispatch/infrastructure/http/downstream-http.client';
import { setDownstreamBreakerState } from './downstream-breaker-metrics';
import { DownstreamCircuitBreakers } from './downstream-circuit-breakers';
import { GRADIENT2_DEFAULT_CONFIG } from './gradient2-concurrency-limiter';

import {
  OK,
  breakerState,
  ignoreFailure,
  listenOnLoopback,
} from '../../../../../../test/support/gateway/downstream-circuit-breakers.spec-support';

describe('DownstreamCircuitBreakers', () => {
  let breakers: DownstreamCircuitBreakers | undefined;

  afterEach(() => {
    breakers?.onApplicationShutdown();
    breakers = undefined;
    jest.useRealTimers();
  });

  it('does not export metric labels for operations outside the catalog', async () => {
    setDownstreamBreakerState('unregistered.operation', 1);

    expect(await getMetrics()).not.toContain(
      'operation="unregistered.operation"',
    );
  });

  it('opens only the affected operation after concurrent failures', async () => {
    const instance = (breakers = new DownstreamCircuitBreakers());
    const failure = new AppError({
      code: 'AI_SERVICE_ERROR',
      message: 'provider failed',
      retryable: true,
      downstreamStatus: 503,
    });

    await Promise.all(
      Array.from({ length: 20 }, () =>
        ignoreFailure(instance, 'writing.task1.grade', failure),
      ),
    );
    expect(await breakerState('writing.task1.grade')).toBe('1');
    await expect(
      instance.execute('writing.task2.grade', async () => OK),
    ).resolves.toBe(OK);

    expect(await breakerState('writing.task1.grade')).toBe('1');
    expect(await breakerState('writing.task2.grade')).toBe('0');
  });

  it('isolates practice preview failures from the standard upstream', async () => {
    const instance = (breakers = new DownstreamCircuitBreakers());
    const operation = 'writing.v2.practice-sessions.micro-exercises.create';
    const failure = new AppError({
      code: 'AI_SERVICE_UNAVAILABLE',
      message: 'Writing dev is unavailable',
      retryable: true,
    });

    const previewFailures = Array.from({ length: 20 }, () =>
      expect(
        instance.execute(
          operation,
          async () => {
            throw failure;
          },
          'ai-writing-practice-preview',
        ),
      ).rejects.toBe(failure),
    );
    await Promise.all(previewFailures);

    await expect(
      instance.execute(
        operation,
        async () => OK,
        'ai-writing-practice-preview',
      ),
    ).rejects.toMatchObject({
      code: 'AI_SERVICE_UNAVAILABLE',
      retryable: true,
    });
    await expect(instance.execute(operation, async () => OK)).resolves.toBe(OK);
    expect(await breakerState(operation)).toBe('0');
    expect(
      await breakerState(
        'writing.v2.practice-sessions.micro-exercises.create:preview',
      ),
    ).toBe('1');
  });

  it('spreads retry hints for simultaneous open-breaker refusals', async () => {
    jest.useFakeTimers();
    const random = jest.fn().mockReturnValueOnce(0).mockReturnValue(0.999);
    const instance = (breakers = new DownstreamCircuitBreakers(random));
    const failure = new AppError({
      code: 'AI_SERVICE_UNAVAILABLE',
      message: 'unavailable',
      retryable: true,
    });
    for (let index = 0; index < 20; index += 1) {
      await ignoreFailure(instance, 'writing.task1.grade', failure);
    }
    await jest.advanceTimersByTimeAsync(5_000);

    const refusals = [25_000, 25_999].map((retryAfterMs) =>
      expect(
        instance.execute('writing.task1.grade', async () => OK),
      ).rejects.toMatchObject({
        code: 'AI_SERVICE_UNAVAILABLE',
        retryable: true,
        retryAfterMs,
      }),
    );
    await Promise.all(refusals);
  });

  it('marks open-breaker refusals not dispatched before fire and on EOPENBREAKER', async () => {
    const instance = (breakers = new DownstreamCircuitBreakers());
    const failure = new AppError({
      code: 'AI_SERVICE_UNAVAILABLE',
      message: 'unavailable',
      retryable: true,
    });
    for (let index = 0; index < 20; index += 1) {
      await ignoreFailure(instance, 'writing.task1.grade', failure);
    }

    let beforeFireError: unknown;
    try {
      await instance.execute('writing.task1.grade', async () => OK);
    } catch (error) {
      beforeFireError = error;
    }
    expect(beforeFireError).toMatchObject({
      code: 'AI_SERVICE_UNAVAILABLE',
      retryable: true,
      diagnostic: 'ai_service:breaker_open',
    });
    expect(beforeFireError).toBeInstanceOf(AppError);
    expect(
      beforeFireError instanceof AppError
        ? beforeFireError.localRefusal
        : undefined,
    ).toBeUndefined();
    expect(isDefinitelyNotDispatched(beforeFireError)).toBe(true);

    // Simulate the race where Opossum opens between admissionRefusal() and fire().
    const originalAdmissionRefusal = Reflect.get(
      instance,
      'admissionRefusal',
    ) as (entry: unknown) => AppError | undefined;
    let calls = 0;
    jest
      .spyOn(
        instance as unknown as {
          admissionRefusal: (entry: unknown) => AppError | undefined;
        },
        'admissionRefusal',
      )
      .mockImplementation((entry) => {
        calls += 1;
        return calls === 1
          ? undefined
          : originalAdmissionRefusal.call(instance, entry);
      });

    let catchError: unknown;
    try {
      await instance.execute('writing.task1.grade', async () => OK);
    } catch (error) {
      catchError = error;
    }
    expect(catchError).toMatchObject({
      code: 'AI_SERVICE_UNAVAILABLE',
      retryable: true,
      diagnostic: 'ai_service:breaker_open',
    });
    expect(isDefinitelyNotDispatched(catchError)).toBe(true);
  });

  // A rejected AIHUB credential fails every request, so the breaker opens; a
  // 408 or 425 says nothing about the service (#845).
  it.each([
    [401, 'AI_SERVICE_UNAVAILABLE', '1'],
    [403, 'AI_SERVICE_UNAVAILABLE', '1'],
    [408, 'AI_SERVICE_ERROR', '0'],
    [425, 'AI_SERVICE_ERROR', '0'],
  ] as const)(
    'a downstream %i answered as %s leaves the breaker state at %s',
    async (status, code, state) => {
      const instance = (breakers = new DownstreamCircuitBreakers());
      const failure = new AppError({
        code,
        message: 'downstream answered',
        retryable: true,
        downstreamStatus: status,
      });

      await Promise.all(
        Array.from({ length: 20 }, () =>
          ignoreFailure(instance, 'writing.task1.grade', failure),
        ),
      );

      expect(await breakerState('writing.task1.grade')).toBe(state);
    },
  );

  it('does not open before 20 calls in the rolling window', async () => {
    const instance = (breakers = new DownstreamCircuitBreakers());
    const failure = new AppError({
      code: 'AI_SERVICE_UNAVAILABLE',
      message: 'unavailable',
      retryable: true,
    });

    for (let index = 0; index < 19; index += 1) {
      await ignoreFailure(instance, 'writing.task1.grade', failure);
    }

    expect(await breakerState('writing.task1.grade')).toBe('0');
  });

  it('counts downstream timeouts as service failures', async () => {
    const instance = (breakers = new DownstreamCircuitBreakers());
    const timeout = new AppError({
      code: 'AI_SERVICE_TIMEOUT',
      message: 'downstream timed out',
      retryable: true,
    });

    for (let index = 0; index < 20; index += 1) {
      await ignoreFailure(instance, 'writing.task1.grade', timeout);
    }

    expect(await breakerState('writing.task1.grade')).toBe('1');
  });

  it.each([
    ['Gradient2 limit', GRADIENT2_DEFAULT_CONFIG, 10],
    [
      'hard ceiling',
      {
        ...GRADIENT2_DEFAULT_CONFIG,
        initialLimit: 20,
        minLimit: 20,
        maxLimit: 20,
      },
      20,
    ],
  ] as const)(
    'keeps %s refusals out of the breaker failure count',
    async (_limitName, config, admittedLimit) => {
      const requestCount = admittedLimit * 3;
      let serverRequestCount = 0;
      let releaseResponses!: () => void;
      let resolveActionsStarted!: () => void;
      let resolveServerRequests!: () => void;
      let resolveRefusalsObserved!: () => void;
      let actionsStarted = 0;
      const refusalErrors: AppError[] = [];
      const responsesReleased = new Promise<void>((resolve) => {
        releaseResponses = resolve;
      });
      const allActionsStarted = new Promise<void>((resolve) => {
        resolveActionsStarted = resolve;
      });
      const allServerRequests = new Promise<void>((resolve) => {
        resolveServerRequests = resolve;
      });
      const expectedRefusals = requestCount - admittedLimit;
      const refusalsObserved = new Promise<void>((resolve) => {
        resolveRefusalsObserved = resolve;
      });
      const server = createServer((_request, response) => {
        serverRequestCount += 1;
        if (serverRequestCount === admittedLimit) resolveServerRequests();
        void responsesReleased.then(() => {
          response.writeHead(200, { 'content-type': 'application/json' });
          return response.end('{}');
        });
      });
      const origin = await listenOnLoopback(server);
      const client = new DownstreamHttpClient(origin, undefined, {}, config);
      const circuitBreakers = (breakers = new DownstreamCircuitBreakers());
      let releaseActions!: () => void;
      const actionsReleased = new Promise<void>((resolve) => {
        releaseActions = resolve;
      });
      // One Organization per call fills the origin to its limit. A refused
      // call's short deadline bounds its fair-share wait; it never dispatches,
      // so that deadline never reaches the wire.
      const request = (index: number) =>
        client.request(
          { method: 'POST', path: '/grade', body: {} },
          {
            downstream: 'ai-writing',
            requestId: 'req_01J8QK3M7XW2P5NRTVA9BCDEFG',
            deadlineMs: index < admittedLimit ? 30_000 : 20,
            signal: AbortSignal.timeout(30_000),
            organizationId: `org_${index}`,
          },
        );
      const calls = Array.from({ length: requestCount }, () =>
        circuitBreakers
          .execute('writing.task1.grade', async () => {
            const index = actionsStarted;
            actionsStarted += 1;
            if (actionsStarted === requestCount) resolveActionsStarted();
            await actionsReleased;
            return request(index);
          })
          .catch((error: unknown) => {
            if (error instanceof AppError) {
              refusalErrors.push(error);
              if (refusalErrors.length === expectedRefusals) {
                resolveRefusalsObserved();
              }
            }
          }),
      );

      try {
        await allActionsStarted;
        releaseActions();
        await Promise.all([refusalsObserved, allServerRequests]);

        expect(serverRequestCount).toBe(admittedLimit);
        expect(refusalErrors).toHaveLength(expectedRefusals);
        expect(refusalErrors[0]).toMatchObject({
          code: 'AI_SERVICE_UNAVAILABLE',
          httpStatus: 503,
          retryable: true,
          diagnostic: 'ai_service:bulkhead_exhausted',
        });
        expect(refusalErrors[0]?.toEnvelope('req_test')).toMatchObject({
          error: { code: 'AI_SERVICE_UNAVAILABLE', retryable: true },
        });
        expect(await breakerState('writing.task1.grade')).toBe('0');
        expect(await getMetrics()).toContain(
          `aihub_downstream_limit_dropped_total{origin="${origin}"} ${expectedRefusals}`,
        );

        releaseResponses();
        await Promise.all(calls);
        await expect(
          circuitBreakers.execute('writing.task1.grade', () => request(0)),
        ).resolves.toMatchObject({ status: 200 });
        expect(serverRequestCount).toBe(admittedLimit + 1);
        expect(await breakerState('writing.task1.grade')).toBe('0');
      } finally {
        releaseActions();
        releaseResponses();
        await Promise.all(calls);
        await client.close();
        server.closeAllConnections();
        await new Promise<void>((resolve, reject) =>
          server.close((error) => (error ? reject(error) : resolve())),
        );
      }
    },
  );
});
