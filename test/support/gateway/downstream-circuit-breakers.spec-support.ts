import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

import { AppError } from '@/common/errors/app-error';
import { getMetrics } from '@/common/observability/metrics/metrics';
import type { InternalAIServiceResponse } from '@/downstream/downstream.types';
import { DownstreamHttpClient } from '@/modules/gateway/dispatch/infrastructure/http/downstream-http.client';
import { DownstreamCircuitBreakers } from '@/modules/gateway/dispatch/infrastructure/protection/downstream-circuit-breakers';

export const OK: InternalAIServiceResponse<unknown> = {
  status: 200,
  headers: {},
  body: {},
};

export async function breakerState(
  operation: string,
): Promise<string | undefined> {
  const prefix = `aihub_breaker_state{operation="${operation}"} `;
  const line = (await getMetrics())
    .split('\n')
    .find((candidate) => candidate.startsWith(prefix));
  return line?.slice(prefix.length);
}

export async function listenOnLoopback(
  server: ReturnType<typeof createServer>,
): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

/** A promise resolved from outside, for holding a controlled reply open. */
export function deferred(): {
  readonly promise: Promise<void>;
  resolve(): void;
} {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return {
    promise,
    resolve: () => {
      resolve();
    },
  };
}

export async function closeLoopbackServer(
  server: ReturnType<typeof createServer> | undefined,
): Promise<void> {
  server?.closeAllConnections();
  await new Promise<void>((resolve, reject) => {
    if (server === undefined) {
      resolve();
      return;
    }
    server.close((error) => (error ? reject(error) : resolve()));
  });
}

export async function executeTwentyTransportFailures(
  client: DownstreamHttpClient,
  circuitBreakers: DownstreamCircuitBreakers,
): Promise<void> {
  for (let index = 0; index < 20; index += 1) {
    await circuitBreakers
      .execute('writing.task1.grade', () =>
        client.request(
          { method: 'POST', path: '/grade', body: {} },
          {
            requestId: `req_transport_${index}`,
            deadlineMs: 5_000,
            signal: AbortSignal.timeout(5_000),
          },
        ),
      )
      .catch(() => undefined);
  }
}

export async function ignoreFailure(
  breakers: DownstreamCircuitBreakers,
  operation: 'writing.task1.grade' | 'writing.task2.grade' | 'speaking.grading',
  error: AppError,
): Promise<void> {
  await breakers
    .execute(operation, async () => {
      throw error;
    })
    .catch(() => undefined);
}
