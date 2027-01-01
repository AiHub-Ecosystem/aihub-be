import {
  type IncomingMessage,
  type ServerResponse,
  createServer,
} from 'node:http';

import { AppError } from '@/common/errors/app-error';
import { createRequestContext } from '@/common/request-context/request-context.factory';
import type { GradeTask2Request } from '@/contracts/writing/grading';
import { task1GradeAdapter } from '@/downstream/writing/task1-grade.adapter';
import { task2GradeAdapter } from '@/downstream/writing/task2-grade.adapter';
import {
  isDefinitelyNotDispatched,
  isRetryablePreSendConnectionFailure,
  markNotDispatched,
} from '@/modules/gateway/dispatch/infrastructure/http/downstream-http-errors';
import { DownstreamHttpClient } from '@/modules/gateway/dispatch/infrastructure/http/downstream-http.client';
import { DownstreamCircuitBreakers } from '@/modules/gateway/dispatch/infrastructure/protection/downstream-circuit-breakers';
import { GRADIENT2_DEFAULT_CONFIG } from '@/modules/gateway/dispatch/infrastructure/protection/gradient2-concurrency-limiter';
import { noOpDispatchAttemptRecord } from '@/modules/metering/testing/no-op-dispatch-attempt-record';

import { fixtureJson } from '../../../../../../test/support/fixtures/json-fixtures';
import {
  OK,
  breakerState,
  closeLoopbackServer,
  deferred,
  ignoreFailure,
  listenOnLoopback,
} from '../../../../../../test/support/gateway/downstream-circuit-breakers.spec-support';
import { eventually } from '../../../../../../test/support/gateway/fault-timing';
import {
  registerHttpOperationDispatcherHooks,
  trackCircuitBreakers,
} from '../../../../../../test/support/gateway/http-operation-dispatcher.spec-hooks';
import {
  context,
  gradeInput,
} from '../../../../../../test/support/gateway/http-operation-dispatcher.spec-support';
import {
  type ProductionOperationDispatcher,
  createHttpOperationDispatcher,
} from '../../../../../../test/support/gateway/http-operation-dispatcher.testing';

const task1Fixture = fixtureJson('ai-writing', 'grade-task1.response.json');
const task2Fixture = fixtureJson('ai-writing', 'grade-task2.response.json');
const task2Input: GradeTask2Request = {
  question: 'Some people think schools should teach coding. Discuss.',
  topic: 'education',
  essay: 'A short essay.',
};
function providerFailure(): AppError {
  return new AppError({
    code: 'AI_SERVICE_ERROR',
    message: 'upstream failure',
    retryable: true,
    downstreamStatus: 503,
  });
}

function localRefusal(): AppError {
  return new AppError({
    code: 'AI_SERVICE_UNAVAILABLE',
    message: 'AI service is temporarily unavailable',
    retryable: true,
    diagnostic: 'ai_service:bulkhead_exhausted',
  });
}

function requestContext(
  requestId: string,
  organizationId: string,
  deadlineMs: number,
) {
  return createRequestContext({
    requestId,
    receivedAt: new Date(),
    deadlineMs,
    organizationId,
    userId: 'student-1',
    identityMode: 'declared_id',
    scopes: [],
  });
}

type DispatcherAdapters = Parameters<typeof createHttpOperationDispatcher>[2];
type DownstreamHandler = (
  request: IncomingMessage,
  response: ServerResponse,
) => void;

async function startDownstream(
  instance: DownstreamCircuitBreakers,
  adapters: DispatcherAdapters,
  handler: DownstreamHandler,
) {
  const server = createServer(handler);
  const origin = await listenOnLoopback(server);
  const client = new DownstreamHttpClient(
    origin,
    undefined,
    {},
    GRADIENT2_DEFAULT_CONFIG,
  );
  const dispatcher = createHttpOperationDispatcher(
    client,
    { mint: async () => 'internal-token' },
    adapters,
    noOpDispatchAttemptRecord,
    undefined,
    undefined,
    () => 0,
    instance,
  );
  return { server, client, dispatcher };
}

async function openHalfOpen(
  instance: DownstreamCircuitBreakers,
  operation: 'writing.task2.grade',
): Promise<void> {
  for (let index = 0; index < 20; index += 1) {
    await ignoreFailure(instance, operation, providerFailure());
  }
  await jest.advanceTimersByTimeAsync(30_000);
  jest.useRealTimers();
}

function earlierSuccessServer(onProbe: (response: ServerResponse) => void) {
  const aStarted = deferred();
  const aReply = deferred();
  let task1Requests = 0;
  const handler: DownstreamHandler = (request, response) => {
    request.resume();
    request.on('end', () => {
      if (request.url !== '/v1/grading-feedback-task1') {
        response.writeHead(404);
        response.end();
        return;
      }
      const count = (task1Requests += 1);
      if (count === 1) {
        aStarted.resolve();
        void aReply.promise.then(() => {
          response.writeHead(200, { 'content-type': 'application/json' });
          return response.end(JSON.stringify(task1Fixture));
        });
        return;
      }
      if (count <= 20) {
        response.writeHead(503, { 'content-type': 'application/json' });
        response.end('{}');
        return;
      }
      onProbe(response);
    });
  };
  return { handler, aStarted, aReply };
}

async function runEarlierSuccess(
  dispatcher: ProductionOperationDispatcher,
  aStarted: ReturnType<typeof deferred>,
  aReply: ReturnType<typeof deferred>,
): Promise<void> {
  const earlier = dispatcher.dispatch(
    'writing.task1.grade',
    gradeInput,
    context(125_000),
  );
  await aStarted.promise;
  for (let index = 0; index < 19; index += 1) {
    await expect(
      dispatcher.dispatch('writing.task1.grade', gradeInput, context(5_000)),
    ).rejects.toMatchObject({ code: 'AI_SERVICE_ERROR' });
  }
  expect(await breakerState('writing.task1.grade')).toBe('1');
  await jest.advanceTimersByTimeAsync(30_000);
  jest.useRealTimers();
  expect(await breakerState('writing.task1.grade')).toBe('2');
  aReply.resolve();
  await expect(earlier).resolves.toMatchObject({
    operation: 'writing.task1.grade',
  });
  expect(await breakerState('writing.task1.grade')).toBe('2');
}

describe('DownstreamCircuitBreakers local refusals and earlier results', () => {
  registerHttpOperationDispatcherHooks();

  it('leaves a half-open breaker waiting for an actual probe after a local limiter refusal', async () => {
    jest.useFakeTimers();
    let instance: DownstreamCircuitBreakers | undefined;
    let client: DownstreamHttpClient | undefined;
    let server: ReturnType<typeof createServer> | undefined;
    try {
      instance = trackCircuitBreakers(new DownstreamCircuitBreakers(() => 0));
      await openHalfOpen(instance, 'writing.task2.grade');
      expect(await breakerState('writing.task2.grade')).toBe('2');

      let holderRequests = 0;
      let probeRequests = 0;
      const holdersReleased = deferred();
      const started = await startDownstream(
        instance,
        [task1GradeAdapter, task2GradeAdapter],
        (request, response) => {
          request.resume();
          request.on('end', () => {
            if (request.url === '/v1/grading-feedback-task1') {
              holderRequests += 1;
              void holdersReleased.promise.then(() => {
                response.writeHead(200, { 'content-type': 'application/json' });
                return response.end(JSON.stringify(task1Fixture));
              });
              return;
            }
            if (request.url === '/v1/grading-feedback-task2') {
              probeRequests += 1;
              response.writeHead(200, { 'content-type': 'application/json' });
              response.end(JSON.stringify(task2Fixture));
              return;
            }
            response.writeHead(404);
            response.end();
          });
        },
      );
      server = started.server;
      client = started.client;
      const { dispatcher } = started;

      const holders = Array.from({ length: 10 }, (_, index) =>
        dispatcher.dispatch(
          'writing.task1.grade',
          gradeInput,
          requestContext(`req_holder_${index}`, `org_holder_${index}`, 30_000),
        ),
      );
      await eventually(async () => holderRequests === 10);

      const refused = await dispatcher
        .dispatch(
          'writing.task2.grade',
          task2Input,
          requestContext('req_probe_refused', 'org_probe_refused', 20),
        )
        .catch((error: unknown) => error);

      expect(refused).toBeInstanceOf(AppError);
      expect(refused).toMatchObject({
        code: 'AI_SERVICE_UNAVAILABLE',
        httpStatus: 503,
        retryable: true,
        diagnostic: 'ai_service:bulkhead_exhausted',
      });
      expect(isDefinitelyNotDispatched(refused)).toBe(true);
      expect(probeRequests).toBe(0);
      expect(await breakerState('writing.task2.grade')).toBe('2');

      holdersReleased.resolve();
      await Promise.all(holders);

      await expect(
        dispatcher.dispatch(
          'writing.task2.grade',
          task2Input,
          requestContext('req_probe_actual', 'org_probe_actual', 30_000),
        ),
      ).resolves.toMatchObject({ operation: 'writing.task2.grade' });
      expect(probeRequests).toBe(1);
      expect(await breakerState('writing.task2.grade')).toBe('0');
    } finally {
      jest.useRealTimers();
      instance?.onApplicationShutdown();
      await client?.close();
      await closeLoopbackServer(server);
    }
  });

  it('keeps 267 local refusals out of the accounting around 33 provider failures', async () => {
    const instance = trackCircuitBreakers(new DownstreamCircuitBreakers());
    let providerCalls = 0;
    let refusalCalls = 0;
    const calls = [
      ...Array.from({ length: 33 }, () =>
        instance
          .execute('writing.task1.grade', async () => {
            providerCalls += 1;
            throw providerFailure();
          })
          .catch(() => undefined),
      ),
      ...Array.from({ length: 267 }, () =>
        instance
          .execute('writing.task1.grade', async () => {
            refusalCalls += 1;
            throw localRefusal();
          })
          .catch(() => undefined),
      ),
    ];
    await Promise.all(calls);

    expect(providerCalls).toBe(33);
    expect(refusalCalls).toBe(267);
    expect(await breakerState('writing.task1.grade')).toBe('1');

    let laterAction = false;
    await expect(
      instance.execute('writing.task1.grade', async () => {
        laterAction = true;
        return OK;
      }),
    ).rejects.toMatchObject({
      code: 'AI_SERVICE_UNAVAILABLE',
      retryable: true,
    });
    expect(laterAction).toBe(false);
  });

  it('does not count local refusals toward the breaker volume threshold', async () => {
    const instance = trackCircuitBreakers(new DownstreamCircuitBreakers());
    await Promise.all(
      Array.from({ length: 267 }, () =>
        instance
          .execute('writing.task2.grade', async () => {
            throw localRefusal();
          })
          .catch(() => undefined),
      ),
    );
    expect(await breakerState('writing.task2.grade')).toBe('0');

    for (let index = 0; index < 19; index += 1) {
      await ignoreFailure(instance, 'writing.task2.grade', providerFailure());
    }
    expect(await breakerState('writing.task2.grade')).toBe('0');
    await ignoreFailure(instance, 'writing.task2.grade', providerFailure());
    expect(await breakerState('writing.task2.grade')).toBe('1');
  });

  it('does not let an earlier admitted success close a half-open breaker while its probe is pending', async () => {
    jest.useFakeTimers();
    const instance = trackCircuitBreakers(
      new DownstreamCircuitBreakers(() => 0),
    );
    const probeStarted = deferred();
    const probeReply = deferred();
    const { handler, aStarted, aReply } = earlierSuccessServer((response) => {
      probeStarted.resolve();
      void probeReply.promise.then(() => {
        response.writeHead(200, { 'content-type': 'application/json' });
        return response.end(JSON.stringify(task1Fixture));
      });
    });
    const { server, client, dispatcher } = await startDownstream(
      instance,
      [task1GradeAdapter, task2GradeAdapter],
      handler,
    );
    try {
      await runEarlierSuccess(dispatcher, aStarted, aReply);

      const probe = dispatcher.dispatch(
        'writing.task1.grade',
        gradeInput,
        context(125_000),
      );
      await probeStarted.promise;

      await expect(
        dispatcher.dispatch('writing.task1.grade', gradeInput, context(5_000)),
      ).rejects.toMatchObject({
        code: 'AI_SERVICE_UNAVAILABLE',
        retryable: true,
      });
      expect(await breakerState('writing.task1.grade')).toBe('2');

      probeReply.resolve();
      await expect(probe).resolves.toMatchObject({
        operation: 'writing.task1.grade',
      });
      expect(await breakerState('writing.task1.grade')).toBe('0');
    } finally {
      jest.useRealTimers();
      instance.onApplicationShutdown();
      await client.close();
      await closeLoopbackServer(server);
    }
  });

  it('does not let an earlier admitted success close a half-open breaker before any probe runs', async () => {
    jest.useFakeTimers();
    const instance = trackCircuitBreakers(
      new DownstreamCircuitBreakers(() => 0),
    );
    let probeRequests = 0;
    const { handler, aStarted, aReply } = earlierSuccessServer((response) => {
      probeRequests += 1;
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify(task1Fixture));
    });
    const { server, client, dispatcher } = await startDownstream(
      instance,
      [task1GradeAdapter],
      handler,
    );
    try {
      await runEarlierSuccess(dispatcher, aStarted, aReply);

      await expect(
        dispatcher.dispatch('writing.task1.grade', gradeInput, context(5_000)),
      ).resolves.toMatchObject({ operation: 'writing.task1.grade' });
      expect(probeRequests).toBe(1);
      expect(await breakerState('writing.task1.grade')).toBe('0');
    } finally {
      jest.useRealTimers();
      instance.onApplicationShutdown();
      await client.close();
      await closeLoopbackServer(server);
    }
  });

  it('reopens a half-open breaker on a genuine 503 probe and keeps concurrent calls refused', async () => {
    jest.useFakeTimers();
    let instance: DownstreamCircuitBreakers | undefined;
    let client: DownstreamHttpClient | undefined;
    let server: ReturnType<typeof createServer> | undefined;
    try {
      instance = trackCircuitBreakers(new DownstreamCircuitBreakers(() => 0));
      await openHalfOpen(instance, 'writing.task2.grade');
      expect(await breakerState('writing.task2.grade')).toBe('2');

      const probeStarted = deferred();
      const probeReply = deferred();
      const started = await startDownstream(
        instance,
        [task2GradeAdapter],
        (request, response) => {
          request.resume();
          request.on('end', () => {
            if (request.url !== '/v1/grading-feedback-task2') {
              response.writeHead(404);
              response.end();
              return;
            }
            probeStarted.resolve();
            void probeReply.promise.then(() => {
              response.writeHead(503, { 'content-type': 'application/json' });
              return response.end('{}');
            });
          });
        },
      );
      server = started.server;
      client = started.client;
      const { dispatcher } = started;
      const probe = dispatcher.dispatch(
        'writing.task2.grade',
        task2Input,
        context(125_000),
      );
      await probeStarted.promise;

      await expect(
        dispatcher.dispatch('writing.task2.grade', task2Input, context(5_000)),
      ).rejects.toMatchObject({
        code: 'AI_SERVICE_UNAVAILABLE',
        retryable: true,
      });
      expect(await breakerState('writing.task2.grade')).toBe('2');

      probeReply.resolve();
      await expect(probe).rejects.toMatchObject({
        code: 'AI_SERVICE_ERROR',
      });
      expect(await breakerState('writing.task2.grade')).toBe('1');
    } finally {
      jest.useRealTimers();
      instance?.onApplicationShutdown();
      await client?.close();
      await closeLoopbackServer(server);
    }
  });

  it('applies neutral local refusals and probe fencing to the practice preview breaker', async () => {
    jest.useFakeTimers();
    try {
      const instance = trackCircuitBreakers(
        new DownstreamCircuitBreakers(() => 0),
      );
      const operation = 'writing.v2.practice-sessions.micro-exercises.create';
      for (let index = 0; index < 20; index += 1) {
        await expect(
          instance.execute(
            operation,
            async () => {
              throw providerFailure();
            },
            'ai-writing-practice-preview',
          ),
        ).rejects.toBeInstanceOf(AppError);
      }
      await jest.advanceTimersByTimeAsync(30_000);
      expect(await breakerState(`${operation}:preview`)).toBe('2');

      await expect(
        instance.execute(
          operation,
          async () => {
            throw localRefusal();
          },
          'ai-writing-practice-preview',
        ),
      ).rejects.toMatchObject({ diagnostic: 'ai_service:bulkhead_exhausted' });
      expect(await breakerState(`${operation}:preview`)).toBe('2');

      await expect(
        instance.execute(
          operation,
          async () => OK,
          'ai-writing-practice-preview',
        ),
      ).resolves.toBe(OK);
      expect(await breakerState(`${operation}:preview`)).toBe('0');
    } finally {
      jest.useRealTimers();
    }
  });

  it('treats any call that never reached the dispatcher as neutral while a pre-send connection failure still opens the breaker', async () => {
    const instance = trackCircuitBreakers(new DownstreamCircuitBreakers());
    for (let index = 0; index < 25; index += 1) {
      await expect(
        instance.execute('writing.task1.grade', async () => {
          throw markNotDispatched(
            new AppError({
              code: 'INTERNAL_ERROR',
              message: 'Downstream HTTP client is not configured',
              retryable: false,
            }),
          );
        }),
      ).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
    }
    expect(await breakerState('writing.task1.grade')).toBe('0');

    const server = createServer();
    const origin = await listenOnLoopback(server);
    await closeLoopbackServer(server);
    const client = new DownstreamHttpClient(origin);
    try {
      for (let index = 0; index < 20; index += 1) {
        const error = await instance
          .execute('writing.task1.grade', () =>
            client.request(
              { method: 'POST', path: '/v1/grading-feedback-task1', body: {} },
              {
                requestId: `req_pre_send_${index}`,
                deadlineMs: 5_000,
                signal: AbortSignal.timeout(5_000),
                environment: 'production',
                organizationId: `org_pre_send_${index}`,
              },
            ),
          )
          .catch((failure: unknown) => failure);
        expect(isRetryablePreSendConnectionFailure(error)).toBe(true);
      }
      expect(await breakerState('writing.task1.grade')).toBe('1');
    } finally {
      await client.close();
    }
  });

  it('keeps breaker entries closed to admission after application shutdown', async () => {
    const instance = trackCircuitBreakers(new DownstreamCircuitBreakers());
    for (let index = 0; index < 20; index += 1) {
      await ignoreFailure(instance, 'writing.task2.grade', providerFailure());
    }
    expect(await breakerState('writing.task2.grade')).toBe('1');
    instance.onApplicationShutdown();
    let actionRan = false;
    await expect(
      instance.execute('writing.task2.grade', async () => {
        actionRan = true;
        return OK;
      }),
    ).rejects.toThrow(/shutdown/i);
    expect(actionRan).toBe(false);
  });

  it('refuses to construct breakers when Opossum has no pending-close symbol', () => {
    const original = Object.getOwnPropertySymbols;
    const spy = jest
      .spyOn(Object, 'getOwnPropertySymbols')
      .mockImplementation((target: object) =>
        'fire' in target && 'status' in target ? [] : original(target),
      );
    try {
      expect(() => new DownstreamCircuitBreakers()).toThrow(/pending-close/);
    } finally {
      spy.mockRestore();
    }
  });
});
