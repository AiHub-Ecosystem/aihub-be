import {
  type Http2Session,
  type ServerHttp2Stream,
  createSecureServer,
  constants as http2Constants,
} from 'node:http2';
import type { AddressInfo } from 'node:net';
import type { TLSSocket } from 'node:tls';
import { Pool } from 'undici/index.js';

import type { DownstreamAdapter } from '@/downstream/downstream-adapter';
import type { DownstreamRequest } from '@/downstream/downstream.types';
import type { DownstreamRetryBudgetPort } from '@/modules/gateway/dispatch/application/policy/downstream-retry-budget.port';
import { DownstreamHttpClient } from '@/modules/gateway/dispatch/infrastructure/http/downstream-http.client';
import { tlsStubCredentials } from './downstream-tls-stub.testing';

export type AttemptAction =
  | 'success'
  | 'refused'
  | 'goaway-below'
  | 'goaway-above'
  | 'hold';

export const requestBody = { essay: 'one logical grading request' };
export const serializedBody = JSON.stringify(requestBody);
export function streamIdOf(stream: ServerHttp2Stream): number {
  if (typeof stream.id !== 'number') {
    throw new Error('HTTP/2 server stream has no assigned ID');
  }
  return stream.id;
}

export function createHttp2Harness(actions: readonly AttemptAction[]) {
  const attempts: string[] = [];
  const streamIds: number[] = [];
  const executions: string[] = [];
  const protocols: string[] = [];
  const sessions: Http2Session[] = [];
  // `goaway-below` is used up when its session opens. HTTP/2 lets a server
  // ignore the streams it excluded, and runtimes differ on whether they emit
  // them, so those streams are never counted as attempts.
  const excludingSessions = new Set<Http2Session | undefined>();
  let nextAction = 0;
  let goawayCount = 0;
  const streamWaiters: Array<{ count: number; resolve: () => void }> = [];
  const goawayResponses: Array<{
    stream: ServerHttp2Stream;
    body: string;
  }> = [];
  const server = createSecureServer({
    ...tlsStubCredentials,
    allowHTTP1: false,
  });
  server.on('secureConnection', (socket: TLSSocket) => {
    protocols.push(
      typeof socket.alpnProtocol === 'string' ? socket.alpnProtocol : '',
    );
  });
  server.on('session', (session) => {
    sessions.push(session);
    session.on('error', () => undefined);
    if (actions[nextAction] === 'goaway-below') {
      nextAction += 1;
      goawayCount += 1;
      excludingSessions.add(session);
      session.goaway(http2Constants.NGHTTP2_NO_ERROR, 0);
    }
  });
  server.on('stream', (stream, headers) => {
    stream.on('error', () => undefined);
    if (excludingSessions.has(stream.session)) {
      stream.resume();
      return;
    }
    const action = actions[nextAction] ?? 'success';
    nextAction += 1;
    attempts.push(`${headers[':method']} ${headers[':path']}`);
    streamIds.push(streamIdOf(stream));
    for (const waiter of streamWaiters.splice(0)) {
      if (attempts.length >= waiter.count) waiter.resolve();
      else streamWaiters.push(waiter);
    }

    if (action === 'refused') {
      stream.close(http2Constants.NGHTTP2_REFUSED_STREAM);
      return;
    }

    const chunks: Buffer[] = [];
    stream.on('data', (chunk: Buffer) => chunks.push(chunk));
    stream.on('end', () => {
      const body = Buffer.concat(chunks).toString();
      if (action === 'goaway-above') {
        goawayResponses.push({ stream, body });
        if (goawayResponses.length === 2) {
          executions.push(
            ...goawayResponses.map(({ body: request }) => request),
          );
          const lastStreamId = Math.max(
            ...goawayResponses.map(({ stream: accepted }) =>
              streamIdOf(accepted),
            ),
          );
          const session = goawayResponses[0]?.stream.session;
          if (session === undefined) {
            throw new Error('HTTP/2 stream has no associated session');
          }
          session.goaway(http2Constants.NGHTTP2_NO_ERROR, lastStreamId);
          for (const { stream: accepted } of goawayResponses) {
            accepted.respond({
              ':status': 200,
              'content-type': 'application/json',
            });
            accepted.end(JSON.stringify({ ok: true }));
          }
        }
      } else if (action === 'success') {
        executions.push(body);
        stream.respond({ ':status': 200, 'content-type': 'application/json' });
        stream.end(JSON.stringify({ ok: true }));
      } else {
        executions.push(body);
      }
    });
  });

  const listening = new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });

  let client: DownstreamHttpClient;
  let pool: Pool;
  let origin: string;
  const ready = (async () => {
    await listening;
    const address = server.address() as AddressInfo;
    origin = `https://127.0.0.1:${address.port}`;
    pool = new Pool(origin, {
      allowH2: true,
      connections: 1,
      connect: { rejectUnauthorized: false },
    });
    client = new DownstreamHttpClient(origin, pool);
  })();

  return {
    attempts,
    streamIds,
    executions,
    protocols,
    get goawayCount() {
      return goawayCount;
    },
    ready,
    get client() {
      return client;
    },
    waitForStreams(count: number): Promise<void> {
      if (attempts.length >= count) return Promise.resolve();
      return new Promise((resolve, reject) => {
        let waiter: { count: number; resolve: () => void };
        const timeout = setTimeout(() => {
          const index = streamWaiters.indexOf(waiter);
          if (index >= 0) streamWaiters.splice(index, 1);
          reject(new Error(`HTTP/2 stream ${count} did not start in time`));
        }, 5_000);
        waiter = {
          count,
          resolve: () => {
            clearTimeout(timeout);
            resolve();
          },
        };
        streamWaiters.push(waiter);
      });
    },
    async close(): Promise<void> {
      await client.close();
      for (const session of sessions) session.destroy();
      if (server.listening) {
        await new Promise<void>((resolve, reject) =>
          server.close((error) => (error ? reject(error) : resolve())),
        );
      }
    },
  };
}

export function jsonRequest(
  client: DownstreamHttpClient,
  signal = AbortSignal.timeout(5_000),
) {
  return client.request(
    {
      method: 'POST',
      path: '/grade',
      body: requestBody,
      contentType: 'application/json',
    },
    {
      downstream: 'ai-writing',
      requestId: 'req_http2_replay',
      deadlineMs: 5_000,
      signal,
    },
  );
}

export const adapter: DownstreamAdapter<unknown, unknown> = {
  operation: 'writing.task1.grade',
  downstream: 'ai-writing',
  buildRequest: (): DownstreamRequest => ({
    method: 'POST',
    path: '/grade',
    body: requestBody,
    contentType: 'application/json',
  }),
  parseResponse: (response) => response.body,
};

export const retryBudget: DownstreamRetryBudgetPort = {
  isEnabled: () => true,
  expectedAttemptMs: () => 100,
  recordFirstAttempt: async () => true,
  reserveRetry: async () => 'admitted',
};
