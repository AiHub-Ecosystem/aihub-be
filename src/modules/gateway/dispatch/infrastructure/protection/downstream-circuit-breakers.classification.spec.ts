import { createServer } from 'node:http';
import { MockAgent } from 'undici/index.js';

import { AppError } from '@/common/errors/app-error';
import type { InternalAIServiceResponse } from '@/downstream/downstream.types';
import { DownstreamHttpClient } from '@/modules/gateway/dispatch/infrastructure/http/downstream-http.client';
import { DownstreamCircuitBreakers } from './downstream-circuit-breakers';

import {
  OK,
  breakerState,
  executeTwentyTransportFailures,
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
  it('counts a pre-send connection refusal as a breaker failure', async () => {
    const server = createServer();
    const origin = await listenOnLoopback(server);
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
    const client = new DownstreamHttpClient(origin);
    const circuitBreakers = (breakers = new DownstreamCircuitBreakers());

    try {
      await executeTwentyTransportFailures(client, circuitBreakers);
      expect(await breakerState('writing.task1.grade')).toBe('1');
    } finally {
      await client.close();
    }
  });

  it.each([
    ['DNS failure', 'ENOTFOUND'],
    ['connect timeout', 'UND_ERR_CONNECT_TIMEOUT'],
  ] as const)(
    'counts a pre-send %s as a breaker failure',
    async (_failureType, code) => {
      const origin = 'https://ai-writing.test';
      const mockAgent = new MockAgent();
      mockAgent.disableNetConnect();
      const pool = mockAgent.get(origin);
      for (let index = 0; index < 20; index += 1) {
        pool
          .intercept({ method: 'POST', path: '/grade' })
          .replyWithError(
            Object.assign(new Error('connection failed'), { code }),
          );
      }
      const client = new DownstreamHttpClient(origin, mockAgent);
      const circuitBreakers = (breakers = new DownstreamCircuitBreakers());

      try {
        await executeTwentyTransportFailures(client, circuitBreakers);
        expect(await breakerState('writing.task1.grade')).toBe('1');
        mockAgent.assertNoPendingInterceptors();
      } finally {
        await client.close();
      }
    },
  );

  it('does not count downstream 4xx responses as service failures', async () => {
    breakers = new DownstreamCircuitBreakers();
    const invalidRequest = new AppError({
      code: 'AI_SERVICE_ERROR',
      message: 'invalid downstream request',
      retryable: false,
      downstreamStatus: 400,
    });

    for (let index = 0; index < 25; index += 1) {
      await ignoreFailure(breakers, 'writing.task1.grade', invalidRequest);
    }

    expect(await breakerState('writing.task1.grade')).toBe('0');
  });

  it('does not count the captured unreadable-audio client error from a provider 500', async () => {
    const instance = (breakers = new DownstreamCircuitBreakers());
    const unreadableAudio = new AppError({
      code: 'AUDIO_UNREADABLE',
      message: 'The audio could not be read',
      retryable: false,
      downstreamStatus: 500,
    });

    for (let index = 0; index < 20; index += 1) {
      await ignoreFailure(instance, 'speaking.grading', unreadableAudio);
    }

    expect(await breakerState('speaking.grading')).toBe('0');
  });

  it('admits one half-open probe and returns the retry hint for blocked calls', async () => {
    jest.useFakeTimers();
    breakers = new DownstreamCircuitBreakers(() => 0.5);
    const failure = new AppError({
      code: 'AI_SERVICE_UNAVAILABLE',
      message: 'unavailable',
      retryable: true,
    });
    for (let index = 0; index < 20; index += 1) {
      await ignoreFailure(breakers, 'writing.task1.grade', failure);
    }
    expect(await breakerState('writing.task1.grade')).toBe('1');

    await jest.advanceTimersByTimeAsync(30_000);
    expect(await breakerState('writing.task1.grade')).toBe('2');

    let completeProbe:
      | ((response: InternalAIServiceResponse<unknown>) => void)
      | undefined;
    const probe = breakers.execute(
      'writing.task1.grade',
      () =>
        new Promise((resolve) => {
          completeProbe = resolve;
        }),
    );
    const blocked = await breakers
      .execute('writing.task1.grade', async () => OK)
      .catch((error: unknown) => error);

    expect(blocked).toMatchObject({
      code: 'AI_SERVICE_UNAVAILABLE',
      retryable: true,
      retryAfterMs: 1_500,
    });
    expect(await breakerState('writing.task1.grade')).toBe('2');
    completeProbe?.(OK);
    await expect(probe).resolves.toBe(OK);
    expect(await breakerState('writing.task1.grade')).toBe('0');
  });
});
