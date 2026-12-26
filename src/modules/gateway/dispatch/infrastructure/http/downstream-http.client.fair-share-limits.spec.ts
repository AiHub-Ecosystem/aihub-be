import { getMetrics } from '@/common/observability/metrics/metrics';
import {
  type HeldServer,
  createHeldServer,
  quietPeriod,
  sendHeldRequest,
  settle,
  withDownshiftedSheddingClient,
  withHeldDownstreamClient,
} from '../../../../../../test/support/gateway/held-downstream.spec-support';
import {
  DownstreamHttpClient,
  MAX_CONCURRENT_REQUESTS_PER_ORIGIN,
  isDefinitelyNotDispatched,
} from './downstream-http.client';

describe('DownstreamHttpClient AI Service Dispatch Fair Share', () => {
  const heldServer = createHeldServer;
  const send = sendHeldRequest;

  function arrived(server: HeldServer, count: number): Promise<void> {
    return server.arrived(count);
  }
  it('removes an aborted waiter from its queue', async () => {
    const server = await heldServer();
    const client = new DownstreamHttpClient(server.origin);
    const pending = Array.from({ length: 8 }, (_, index) =>
      send(client, `A${index}`, 'org_a'),
    );
    try {
      await arrived(server, 8);
      const caller = new AbortController();
      const abandoned = send(client, 'A8', 'org_a', 30_000, caller.signal);
      pending.push(send(client, 'A9', 'org_a'));
      caller.abort();
      // An abort ends the wait as its bound would: A sits at its ceiling.
      const error = await settle(abandoned);
      expect(error).toMatchObject({
        code: 'CONCURRENCY_LIMIT',
        diagnostic: 'dispatch:fair_share_exceeded',
      });
      expect(isDefinitelyNotDispatched(error)).toBe(true);

      server.answerNext();
      await arrived(server, 9);
      expect(server.arrivals[8]).toBe('A9');
    } finally {
      await server.stop();
      await Promise.allSettled(pending);
      await client.close();
    }
  });

  it('counts every dispatch without an Organization in one shared bucket', async () => {
    const server = await heldServer();
    const client = new DownstreamHttpClient(server.origin);
    const pending = Array.from({ length: 10 }, (_, index) =>
      send(client, `trial${index}`, undefined),
    );
    try {
      await arrived(server, 8);
      // real-timer-ok: only elapsed time shows no further request was admitted
      await quietPeriod();
      expect(server.arrivals).toHaveLength(8);
    } finally {
      await server.stop();
      await Promise.allSettled(pending);
      await client.close();
    }
  });

  it('preserves fair share and avoids shedding while one Organization drains across a limit reduction', async () => {
    await withDownshiftedSheddingClient(
      2,
      async ({ server, client, pending, send: sendReq, level, scheduler }) => {
        // 2 completions step 20 -> 18.2 -> 16.58 (16), leaving 15 held by org_a
        // (93.75% of 16, above ceiling 14).
        expect(client.concurrencySnapshot()[0]).toMatchObject({
          limit: 16,
          inFlight: 15,
          sheddingDenominator: 17,
        });
        expect(await getMetrics()).toContain(
          `aihub_downstream_concurrency_limit{origin="${server.origin}"} 16`,
        );

        scheduler.runPass();
        expect(level.current()).toBe(0);

        // Organization A is above its lowered ceiling (15 >= 14), so its own next
        // dispatch cannot take the remaining 16th slot.
        const overCeiling = await settle(sendReq('A_extra', 'org_a', 20));
        expect(overCeiling).toMatchObject({
          code: 'CONCURRENCY_LIMIT',
          diagnostic: 'dispatch:fair_share_exceeded',
        });

        // Organization B can still use the remaining 16th slot without shedding.
        pending.push(sendReq('B0', 'org_b'));
        await server.arrived(28);
        expect(server.arrivals[27]).toBe('B0');

        // Two Organizations hold 16/16 slots, but no wait failed: no shedding.
        expect(client.concurrencySnapshot()[0]).toMatchObject({
          limit: 16,
          inFlight: 16,
          sheddingDenominator: 16,
        });
        scheduler.runPass();
        expect(level.current()).toBe(0);

        // org_b holds one of its eight slots, so a wait it loses is real
        // saturation, and that sheds.
        const starved = await settle(sendReq('B1', 'org_b', 20));
        expect(starved).toMatchObject({ code: 'AI_SERVICE_UNAVAILABLE' });
        scheduler.runPass();
        expect(level.current()).toBe(1);

        // Even if a slow completion reduces the target again (15), two
        // Organizations keep sheddingDenominator at the adaptive target (15/15).
        server.answerNext();
        await Promise.allSettled(pending.slice(2, 3));
        expect(client.concurrencySnapshot()[0]).toMatchObject({
          limit: 15,
          inFlight: 15,
          sheddingDenominator: 15,
        });
        scheduler.runPass();
        expect(level.current()).toBe(1);
      },
    );
  });

  it('switches sheddingDenominator to target while a competing Organization queues against draining holds', async () => {
    await withDownshiftedSheddingClient(
      5,
      async ({ client, send: sendReq, level, scheduler }) => {
        // Five completions drop target 20 -> 12 while 12 of org_a remain in flight.
        expect(client.concurrencySnapshot()[0]).toMatchObject({
          limit: 12,
          inFlight: 12,
          sheddingDenominator: 14,
        });
        scheduler.runPass();
        expect(level.current()).toBe(0);

        // Competing org_b cannot take a slot (12 >= 12) and queues.
        const competitorController = new AbortController();
        const competitor = sendReq(
          'B_queued',
          'org_b',
          30_000,
          competitorController.signal,
        );
        expect(client.concurrencySnapshot()[0]).toMatchObject({
          limit: 12,
          inFlight: 12,
          sheddingDenominator: 12,
        });
        scheduler.runPass();
        expect(level.current()).toBe(0);

        // When org_b departs without a slot, single-Organization denominator restores.
        competitorController.abort();
        await settle(competitor);
        expect(client.concurrencySnapshot()[0]).toMatchObject({
          limit: 12,
          inFlight: 12,
          sheddingDenominator: 14,
        });
      },
    );
  });

  it('preserves the hard origin ceiling even when adaptive config allows more', async () => {
    await withHeldDownstreamClient(
      { initialLimit: 25, minLimit: 2, maxLimit: 25 },
      async ({ server, pending, send: sendReq }) => {
        // Two Organizations together stay below each Organization's ceiling of 22
        // at adaptive limit 25, so only MAX_CONCURRENT_REQUESTS_PER_ORIGIN (20) caps them.
        for (let index = 0; index < 22; index += 1) {
          pending.push(sendReq(`H${index}`, index < 11 ? 'org_a' : 'org_b'));
        }
        await server.arrived(MAX_CONCURRENT_REQUESTS_PER_ORIGIN);
        // real-timer-ok: only elapsed time shows no further request was admitted
        await quietPeriod();
        expect(server.arrivals).toHaveLength(
          MAX_CONCURRENT_REQUESTS_PER_ORIGIN,
        );
      },
    );
  });

  it('recovers capacity at limit 2 when waiters expire before a slower healthy completion', async () => {
    await withHeldDownstreamClient(
      { initialLimit: 2, rttTolerance: 1_000_000 },
      async ({ server, client, pending, send: sendReq }) => {
        // Round 0 moves internal estimate from 2.0 to 2.2 (floor still 2).
        // Rounds 1..4 start strictly between 2 and 3, where 1 in-flight < 2.2 / 2
        // would skip growth unless the expired waiter left demand evidence.
        for (let round = 0; round < 5; round += 1) {
          const active = sendReq(`A${round}`, 'org_a');
          pending.push(active);
          await server.arrived(round + 1);

          const expired = await settle(sendReq(`W${round}`, 'org_a', 20));
          expect(expired).toMatchObject({
            code: 'CONCURRENCY_LIMIT',
            diagnostic: 'dispatch:fair_share_exceeded',
          });

          server.answerNext();
          await active;
        }

        expect(client.concurrencySnapshot()[0]?.limit).toBeGreaterThan(2);
      },
    );
  });

  it('does not inflate capacity from aborted waiters, queue-full refusals, or a later idle origin', async () => {
    await withHeldDownstreamClient(
      { initialLimit: 2, rttTolerance: 1_000_000 },
      async ({ server, client, pending, send: sendReq }) => {
        // One expired-waiter episode lifts the internal estimate to 2.2 (limit 2).
        const seeded = sendReq('seed', 'org_a');
        pending.push(seeded);
        await server.arrived(1);
        await settle(sendReq('seed_wait', 'org_a', 20));
        server.answerNext();
        await seeded;

        // Queue-full refusals (before queue entry) + aborted waiters must not grow limit.
        const queueFullActive = sendReq('qf_active', 'org_a');
        pending.push(queueFullActive);
        await server.arrived(2);
        const controllers = Array.from(
          { length: 10 },
          () => new AbortController(),
        );
        const queued = controllers.map((controller, index) =>
          sendReq(`qf_wait_${index}`, 'org_a', 30_000, controller.signal),
        );
        const queueFullRefusal = await settle(sendReq('qf_overflow', 'org_a'));
        expect(queueFullRefusal).toMatchObject({
          code: 'CONCURRENCY_LIMIT',
          diagnostic: 'dispatch:fair_share_exceeded',
        });
        for (const controller of controllers) {
          controller.abort();
        }
        await Promise.allSettled(queued);
        server.answerNext();
        await queueFullActive;

        // Subsequent aborted waiters and lone idle requests must not push limit to 3.
        for (let round = 1; round <= 10; round += 1) {
          const active = sendReq(`A${round}`, 'org_a');
          pending.push(active);
          await server.arrived(round + 2);
          if (round % 2 === 1) {
            const caller = new AbortController();
            const aborted = sendReq(
              `abort_${round}`,
              'org_a',
              30_000,
              caller.signal,
            );
            caller.abort();
            await settle(aborted);
          }
          server.answerNext();
          await active;
        }

        expect(client.concurrencySnapshot()[0]?.limit).toBe(2);
      },
    );
  });

  it('reports queue depth and wait time by origin and Environment', async () => {
    const server = await heldServer();
    const client = new DownstreamHttpClient(server.origin);
    const pending = Array.from({ length: 11 }, (_, index) =>
      send(client, `A${index}`, 'org_a'),
    );
    try {
      await arrived(server, 8);
      const labels = `origin="${server.origin}",environment="production"`;
      const payload = await getMetrics();
      expect(payload).toContain(`aihub_dispatch_fair_queue_depth{${labels}} 3`);
      expect(payload).toContain(
        `aihub_dispatch_fair_queue_wait_seconds_count{${labels}} 8`,
      );
    } finally {
      await server.stop();
      await Promise.allSettled(pending);
      await client.close();
    }
  });
});
