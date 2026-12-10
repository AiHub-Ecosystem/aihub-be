import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

import type { AppError } from '@/common/errors/app-error';
import {
  type HeldServer,
  createHeldServer,
  quietPeriod,
  sendHeldRequest,
  settle,
  withHeldDownstreamClient,
} from '../../../../../../test/support/gateway/held-downstream.spec-support';
import {
  DownstreamHttpClient,
  isDefinitelyNotDispatched,
} from './downstream-http.client';

describe('DownstreamHttpClient AI Service Dispatch Fair Share', () => {
  const heldServer = createHeldServer;
  const send = sendHeldRequest;

  function arrived(server: HeldServer, count: number): Promise<void> {
    return server.arrived(count);
  }
  it('dispatches another Organization at once while one Organization bursts', async () => {
    const server = await heldServer();
    const client = new DownstreamHttpClient(server.origin);
    const burst = Array.from({ length: 100 }, (_, index) =>
      send(client, `A${index}`, 'org_a'),
    );
    const settled = Promise.allSettled(burst);
    try {
      // The initial adaptive limit is 10, so one Organization holds at most 8.
      await arrived(server, 8);
      burst.push(send(client, 'B', 'org_b'));
      await arrived(server, 9);
      expect(
        server.arrivals.slice(0, 8).every((who) => who.startsWith('A')),
      ).toBe(true);
      expect(server.arrivals[8]).toBe('B');
    } finally {
      await server.stop();
      await Promise.allSettled(burst);
      await settled;
      await client.close();
    }
  });

  it("serves a waiting Organization before a bursting Organization's backlog", async () => {
    const server = await heldServer();
    const client = new DownstreamHttpClient(server.origin);
    const pending = Array.from({ length: 20 }, (_, index) =>
      send(client, `A${index}`, 'org_a'),
    );
    try {
      await arrived(server, 8);
      pending.push(send(client, 'C0', 'org_c'), send(client, 'C1', 'org_c'));
      await arrived(server, 10);
      // The origin is full: B waits behind A's queued backlog.
      pending.push(send(client, 'B', 'org_b'));
      // real-timer-ok: only elapsed time shows no further request was admitted
      await quietPeriod();
      expect(server.arrivals).toHaveLength(10);

      server.answerNext();
      await arrived(server, 11);
      expect(server.arrivals[10]).toBe('B');
    } finally {
      await server.stop();
      await Promise.allSettled(pending);
      await client.close();
    }
  });

  it.each([
    [20, 17],
    [10, 8],
    [2, 1],
  ])(
    'caps one Organization at an adaptive limit of %i to %i slots',
    async (limit, ceiling) => {
      await withHeldDownstreamClient(
        { initialLimit: limit, minLimit: limit, maxLimit: limit },
        async ({ server, pending, send: sendReq }) => {
          for (let index = 0; index < 30; index += 1) {
            pending.push(sendReq(`A${index}`, 'org_a'));
          }
          await server.arrived(ceiling);
          // real-timer-ok: only elapsed time shows no further request was admitted
          await quietPeriod();
          expect(server.arrivals).toHaveLength(ceiling);
        },
      );
    },
  );

  it('refuses a full Organization queue with 429 without affecting another Organization', async () => {
    const server = await heldServer();
    const client = new DownstreamHttpClient(server.origin);
    // Eight hold slots and ten wait; the nineteenth finds its queue full.
    const pending = Array.from({ length: 18 }, (_, index) =>
      send(client, `A${index}`, 'org_a'),
    );
    try {
      await arrived(server, 8);
      const refused = await settle(send(client, 'A18', 'org_a'));
      expect(refused).toMatchObject({
        code: 'CONCURRENCY_LIMIT',
        httpStatus: 429,
        retryable: true,
        diagnostic: 'dispatch:fair_share_exceeded',
      } satisfies Partial<AppError>);
      expect((refused as AppError).retryAfterMs).toBeGreaterThanOrEqual(500);
      expect(isDefinitelyNotDispatched(refused)).toBe(true);

      pending.push(send(client, 'B', 'org_b'));
      await arrived(server, 9);
      expect(server.arrivals[8]).toBe('B');
    } finally {
      await server.stop();
      await Promise.allSettled(pending);
      await client.close();
    }
  });

  it('ends a wait at the dispatch deadline, as 429 at the ceiling and 503 below it', async () => {
    const server = await heldServer();
    const client = new DownstreamHttpClient(server.origin);
    const pending = [
      ...Array.from({ length: 8 }, (_, index) =>
        send(client, `A${index}`, 'org_a'),
      ),
      send(client, 'C0', 'org_c'),
      send(client, 'C1', 'org_c'),
    ];
    try {
      await arrived(server, 10);
      const overShare = await settle(send(client, 'A8', 'org_a', 30));
      expect(overShare).toMatchObject({
        code: 'CONCURRENCY_LIMIT',
        diagnostic: 'dispatch:fair_share_exceeded',
      });
      const saturated = await settle(send(client, 'B', 'org_b', 30));
      expect(saturated).toMatchObject({
        code: 'AI_SERVICE_UNAVAILABLE',
        httpStatus: 503,
        diagnostic: 'ai_service:bulkhead_exhausted',
      });
      expect(isDefinitelyNotDispatched(saturated)).toBe(true);
      expect(server.arrivals).toHaveLength(10);
    } finally {
      await server.stop();
      await Promise.allSettled(pending);
      await client.close();
    }
  });

  it('ends a wait after 2 s when the dispatch deadline is longer', async () => {
    const server = await heldServer();
    const client = new DownstreamHttpClient(server.origin);
    const pending = Array.from({ length: 10 }, (_, index) =>
      send(client, `X${index}`, `org_${index}`),
    );
    try {
      await arrived(server, 10);
      const startedAt = performance.now();
      const refused = await settle(send(client, 'B', 'org_b'));
      const waitedMs = performance.now() - startedAt;
      expect(refused).toMatchObject({ code: 'AI_SERVICE_UNAVAILABLE' });
      expect(waitedMs).toBeGreaterThanOrEqual(1_950);
      expect(waitedMs).toBeLessThan(3_000);
    } finally {
      await server.stop();
      await Promise.allSettled(pending);
      await client.close();
    }
  });

  it('lets the adaptive limit recover while one Organization is held to its share', async () => {
    const server = createServer((_request, response) => {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end('{}');
    });
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    // The origin sits at the adaptive minimum, where the share allows one slot.
    // A huge RTT tolerance pins the gradient at 1, so only the treatment of
    // queued demand decides whether the limit grows, not machine latency.
    const client = new DownstreamHttpClient(
      origin,
      undefined,
      {},
      {
        initialLimit: 2,
        minLimit: 2,
        maxLimit: 20,
        queueSize: 1,
        smoothing: 0.2,
        rttTolerance: 1_000,
        longWindow: 600,
      },
    );
    try {
      for (let round = 0; round < 40; round += 1) {
        await Promise.allSettled(
          Array.from({ length: 6 }, (_, index) =>
            send(client, `A${round}_${index}`, 'org_a'),
          ),
        );
      }
      // A healthy provider with queued demand must earn capacity back.
      expect(client.concurrencySnapshot()[0]?.limit).toBeGreaterThan(2);
    } finally {
      server.closeAllConnections();
      await client.close();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    }
  });
});
