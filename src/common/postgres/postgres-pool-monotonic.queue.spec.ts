import { type PoolClient } from 'pg';

import {
  ControlledClocks,
  advance,
  assertSlotReturnedExactlyOnce,
  clientOf,
  createSyntheticTransport,
  flush,
  holdVerification,
  installMonotonicClocks,
  makePool,
  metricLine,
  outcomeOf,
  refusedError,
  startHeldVerification,
} from '../../../test/support/postgres/postgres-pool-monotonic.spec-support';
import {
  POSTGRES_ACQUISITION_TIMEOUT_MS,
  POSTGRES_CONNECT_TIMEOUT_MS,
  POSTGRES_RETRY_CEILING_MS,
} from './postgres-pool';

describe('Postgres pool monotonic deadlines (#2167)', () => {
  let clocks: ControlledClocks;

  beforeEach(() => {
    // Longest backoff draws keep the schedule deterministic here.
    clocks = installMonotonicClocks(0.999);
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('reserves FIFO capacity for the older eligible waiter against re-entrant reads from an expired callback', async () => {
    const transport = createSyntheticTransport();
    // max=3: three slot holders, one expired waiter, two eligible waiters.
    const pool = makePool(transport, 3);
    const holderA = outcomeOf(pool.connect());
    const holderB = outcomeOf(pool.connect());
    const holderC = outcomeOf(pool.connect());
    const order: string[] = [];
    let newcomer: { current: unknown } | undefined;
    // Expired waiter's public callback re-enters pool.connect() synchronously.
    pool.connect((error) => {
      if (error !== undefined) {
        order.push('expired');
        newcomer = outcomeOf(pool.connect());
        order.push('newcomer-started');
      }
    });
    clocks.jumpMono(100);
    const eligible1 = outcomeOf(
      pool.connect().then((client) => {
        order.push('eligible1');
        return client;
      }),
    );
    clocks.jumpMono(110);
    const eligible2 = outcomeOf(
      pool.connect().then((client) => {
        order.push('eligible2');
        return client;
      }),
    );
    expect(pool.waitingCount).toBe(3);

    // Elapsed 270 ms, expiry timers withheld. Destroy-on-release forces a
    // fresh handshake so checkout order is observable on the transport.
    clocks.jumpMono(270);
    const firstHolder = transport.clients[0];
    expect(firstHolder).toBeDefined();
    if (firstHolder !== undefined) firstHolder.transactionStatus = 'T';
    firstHolder?.succeed();
    await flush();
    clientOf(holderA).release();
    await flush();

    // The expired callback fired and started its newcomer, but the older
    // eligible waiters own the freed capacity in FIFO order: exactly one
    // new physical client (eligible1's), eligible2 still queued, and no
    // handshake for the newcomer yet.
    expect(order).toEqual(['expired', 'newcomer-started']);
    expect(newcomer?.current).toBe('pending');
    expect(eligible1.current).toBe('pending');
    expect(eligible2.current).toBe('pending');
    expect(transport.clients).toHaveLength(4);
    expect(pool.waitingCount).toBe(2);

    transport.clients.at(-1)?.succeed();
    await flush();
    expect(order).toEqual(['expired', 'newcomer-started', 'eligible1']);

    clientOf(eligible1).release();
    await flush();
    // The eligible waiter's slot is reusable: the newcomer is promoted by
    // the wrapper and borrows without exceeding capacity. pg-pool may hand
    // it the just-released idle client, so assert promotion (waitingCount
    // drains) and successful settlement rather than a fourth handshake.
    expect(pool.waitingCount).toBe(1);
    // pg-pool pulses its internal queue on nextTick after an idle release;
    // advanceTimersByTimeAsync drains that queue between timer turns.
    await jest.advanceTimersByTimeAsync(0);
    await flush();
    if (eligible2.current === 'pending') {
      transport.clients.at(-1)?.succeed();
      await flush();
    }
    expect(order).toEqual([
      'expired',
      'newcomer-started',
      'eligible1',
      'eligible2',
    ]);
    clientOf(eligible2).release();
    await flush();
    expect(pool.waitingCount).toBe(0);
    await jest.advanceTimersByTimeAsync(0);
    await flush();
    if (newcomer?.current === 'pending') {
      transport.clients.at(-1)?.succeed();
      await flush();
    }
    expect(newcomer?.current).not.toBe('pending');
    const newcomerClient =
      newcomer === undefined ? undefined : clientOf(newcomer);
    expect(newcomerClient).toBeDefined();
    newcomerClient?.release();
    transport.clients[1]?.succeed();
    await flush();
    clientOf(holderB).release();
    transport.clients[2]?.succeed();
    await flush();
    clientOf(holderC).release();
    await pool.end();
  });

  it('treats the exact 250 ms queue boundary as expired for a promoted waiter', async () => {
    const transport = createSyntheticTransport();
    const pool = makePool(transport, 2);
    const holderA = outcomeOf(pool.connect());
    const holderB = outcomeOf(pool.connect());
    const waiter = outcomeOf(pool.connect());

    clocks.jumpMono(POSTGRES_ACQUISITION_TIMEOUT_MS);
    const firstHolder = transport.clients[0];
    if (firstHolder !== undefined) firstHolder.transactionStatus = 'T';
    transport.clients[0]?.succeed();
    await flush();
    clientOf(holderA).release();
    await flush();

    expect(waiter.current).toMatchObject({ code: 'P2024' });
    // Destroy-on-release removed the holder; no new handshake was started
    // for the expired waiter.
    expect(transport.clients).toHaveLength(2);
    transport.clients[1]?.succeed();
    await flush();
    clientOf(holderB).release();
    await pool.end();
  });

  it('delivers one P2024 callback when the breaker opens on an expiring waiter', async () => {
    const transport = createSyntheticTransport();
    const pool = makePool(transport, 1);
    const holder = outcomeOf(pool.connect());
    const waiterCallbacks = [0, 0, 0, 0, 0];

    // Four ordinary expiries feed the breaker; the fifth opens it while that
    // same waiter is still queued for the drain.
    for (let index = 0; index < waiterCallbacks.length; index += 1) {
      pool.connect(() => {
        waiterCallbacks[index] = (waiterCallbacks[index] ?? 0) + 1;
      });
      expect(pool.waitingCount).toBe(1);
      await advance(POSTGRES_ACQUISITION_TIMEOUT_MS);
    }

    expect(waiterCallbacks).toEqual([1, 1, 1, 1, 1]);
    transport.clients[0]?.succeed();
    await flush();
    clientOf(holder).release();
    await pool.end();
  });

  it('lets a healthy slow first handshake succeed at 1500 ms and starts its budget at slot acquisition', async () => {
    const transport = createSyntheticTransport();
    const pool = makePool(transport, 2);
    const first = outcomeOf(pool.connect());
    const second = outcomeOf(pool.connect());

    // The second borrower started its first handshake immediately at 0 ms
    // (pg-pool spare capacity), so completing it at 1500 ms succeeds inside
    // the 3 s first-attempt budget from slot acquisition.
    clocks.jumpMono(1_500);
    transport.clients.at(-1)?.succeed();
    await flush();
    expect(second.current).not.toBe('pending');
    expect(second.current).not.toMatchObject({ code: 'P2024' });
    clientOf(second).release();

    // The first borrower is still in flight; completing it also succeeds.
    transport.clients[0]?.succeed();
    await flush();
    expect(first.current).not.toBe('pending');
    clientOf(first).release();
    await pool.end();
  });

  it('keeps the queue wait and first-handshake budgets separate at slot acquisition', async () => {
    const transport = createSyntheticTransport();
    // max=1 serializes borrowers: the second waits for the slot.
    const pool = makePool(transport, 1);
    const first = outcomeOf(pool.connect());
    const second = outcomeOf(pool.connect());
    expect(pool.waitingCount).toBe(1);

    // Release the holder at elapsed 249 ms (inside the waiter's 250 ms queue
    // budget), so a 3 s budget measured from creation would end at 3000 ms.
    clocks.jumpMono(249);
    const holder = transport.clients[0];
    if (holder !== undefined) holder.transactionStatus = 'T';
    transport.clients[0]?.succeed();
    await flush();
    clientOf(first).release();
    await flush();
    expect(transport.clients.length).toBeGreaterThanOrEqual(2);
    const connecting = transport.clients.at(-1);
    if (connecting === undefined) throw new Error('expected a handshake');
    expect(connecting.connectionTimeoutMillis).toBe(
      POSTGRES_CONNECT_TIMEOUT_MS,
    );

    // Complete the handshake and UTC verification at 3100 ms: after a
    // creation-origin deadline (3000 ms) but before the 3249 ms deadline
    // measured from slot acquisition.
    const verification = holdVerification(connecting);
    clocks.jumpMono(1_000);
    connecting.succeed();
    await flush();
    expect(connecting.queryMock).toHaveBeenCalledTimes(1);
    clocks.jumpMono(3_100);
    verification.complete();
    await flush();
    expect(second.current).not.toBe('pending');
    expect(second.current).not.toMatchObject({ code: 'P2024' });
    clientOf(second).release();
    await pool.end();
  });

  it.each([
    { direction: 'backward', wallStepMs: -5_000 },
    { direction: 'forward', wallStepMs: 5_000 },
  ])(
    'measures retry latency by elapsed time despite $direction wall steps',
    async ({ wallStepMs }) => {
      const transport = createSyntheticTransport();
      const pool = makePool(transport);
      const beforeLine = await metricLine(
        'aihub_postgres_pool_connect_retry_latency_seconds_count{pool="integration-test",outcome="success"} ',
      );
      const before =
        beforeLine === undefined ? 0 : Number(beforeLine.split(' ').at(-1));
      const beforeSumLine = await metricLine(
        'aihub_postgres_pool_connect_retry_latency_seconds_sum{pool="integration-test",outcome="success"} ',
      );
      const beforeSum =
        beforeSumLine === undefined
          ? 0
          : Number(beforeSumLine.split(' ').at(-1));
      const outcome = outcomeOf(pool.connect());

      clocks.jumpMono(80);
      transport.clients[0]?.fail(refusedError());
      await flush();
      clocks.jumpMono(110);
      await advance(30);
      // Retry attempt runs 100 ms of elapsed time while the wall clock steps
      // by 5 s in either direction: latency must observe 0.1 s.
      clocks.jumpMono(210);
      clocks.stepWall(wallStepMs);
      transport.clients[1]?.succeed();
      await flush();

      expect(outcome.current).not.toBe('pending');
      clientOf(outcome).release();
      const afterLine = await metricLine(
        'aihub_postgres_pool_connect_retry_latency_seconds_count{pool="integration-test",outcome="success"} ',
      );
      const after =
        afterLine === undefined ? 0 : Number(afterLine.split(' ').at(-1));
      expect(after).toBe(before + 1);
      const sumLine = await metricLine(
        'aihub_postgres_pool_connect_retry_latency_seconds_sum{pool="integration-test",outcome="success"} ',
      );
      expect(sumLine).toBeDefined();
      const sum = sumLine === undefined ? 0 : Number(sumLine.split(' ').at(-1));
      // Isolated increment: exactly this attempt's 100 ms elapsed duration,
      // unaffected by the 5 s wall-clock step or other tests' observations.
      expect(sum - beforeSum).toBeCloseTo(0.1, 6);
      await pool.end();
    },
  );

  it.each([
    {
      kind: 'first',
      connectAt: 2_900,
      completeAt: POSTGRES_CONNECT_TIMEOUT_MS,
    },
    { kind: 'first', connectAt: 2_900, completeAt: 3_005 },
    {
      kind: 'retry',
      connectAt: POSTGRES_RETRY_CEILING_MS - 10,
      completeAt: POSTGRES_RETRY_CEILING_MS,
    },
    { kind: 'retry', connectAt: 995, completeAt: 1_005 },
  ] as const)(
    'refuses a $kind UTC verification completing at $completeAt ms with expiry withheld, disposing once',
    async ({ kind, connectAt, completeAt }) => {
      const transport = createSyntheticTransport();
      const pool = makePool(transport);
      // First attempts acquired their slot at 0 ms (3 s bound); retries share
      // the 1 s ceiling from request creation. Expiry delivery is withheld.
      const { client, verification, callbackCount, callbackError } =
        await startHeldVerification(transport, clocks, pool, kind, connectAt);
      clocks.jumpMono(completeAt);
      verification.complete();
      await flush();
      expect(callbackCount()).toBe(1);
      expect(callbackError()).toMatchObject({ code: 'P2024' });
      expect(transport.removed).toContain(client);
      expect(
        transport.removed.filter((entry) => entry === client),
      ).toHaveLength(1);
      // Overdue expiry delivery after the late completion must not resettle.
      await jest.advanceTimersByTimeAsync(POSTGRES_CONNECT_TIMEOUT_MS);
      expect(callbackCount()).toBe(1);
      await assertSlotReturnedExactlyOnce(pool, transport);
      expect(callbackCount()).toBe(1);
    },
  );

  it.each([
    {
      kind: 'first',
      connectAt: 0,
      expiryAt: POSTGRES_CONNECT_TIMEOUT_MS,
      advanceMs: POSTGRES_CONNECT_TIMEOUT_MS,
    },
    {
      kind: 'retry',
      connectAt: 110,
      expiryAt: POSTGRES_RETRY_CEILING_MS,
      advanceMs: POSTGRES_RETRY_CEILING_MS - 110,
    },
  ] as const)(
    'settles a $kind UTC verification expiring by timer and ignores its later completion exactly once',
    async ({ kind, connectAt, expiryAt, advanceMs }) => {
      const transport = createSyntheticTransport();
      const pool = makePool(transport);
      const { client, verification, callbackCount, callbackError } =
        await startHeldVerification(transport, clocks, pool, kind, connectAt);
      // Deliver the attempt's expiry timer: settlement and disposal once.
      clocks.jumpMono(expiryAt);
      await advance(advanceMs);
      expect(callbackCount()).toBe(1);
      expect(callbackError()).toMatchObject({ code: 'P2024' });
      expect(
        transport.removed.filter((entry) => entry === client),
      ).toHaveLength(1);
      // The verification query completing after settlement must not re-settle,
      // re-dispose, or lend the connection.
      verification.complete();
      await flush();
      expect(callbackCount()).toBe(1);
      expect(callbackError()).toMatchObject({ code: 'P2024' });
      expect(
        transport.removed.filter((entry) => entry === client),
      ).toHaveLength(1);
      await assertSlotReturnedExactlyOnce(pool, transport);
      expect(callbackCount()).toBe(1);
    },
  );

  it('keeps callback checkout working through the installed pg-pool', async () => {
    const transport = createSyntheticTransport();
    transport.succeedAll();
    const pool = makePool(transport);
    const borrowed = await new Promise<PoolClient>((resolve, reject) => {
      pool.connect((error, client) => {
        if (error !== undefined || client === undefined) {
          reject(error ?? new Error('missing client'));
          return;
        }
        resolve(client);
      });
    });
    borrowed.release();
    expect(transport.clients).toHaveLength(1);
    await pool.end();
  });

  it('borrows through the real pool.query path and returns the result', async () => {
    const transport = createSyntheticTransport();
    transport.succeedAll();
    const pool = makePool(transport);
    const result = await pool.query<{ v: number }>('SELECT 1 AS v');
    expect(result.rows).toEqual([{ utc: true, v: 1 }]);
    // The query ran on the synthetic client and released it back to the
    // pool for reuse: totalCount stays 1 and idleCount returns to 1.
    expect(transport.clients).toHaveLength(1);
    const client = transport.clients[0];
    // Call 1 is the UTC verification probe; the business query is call 2.
    expect(client?.queryMock).toHaveBeenCalledTimes(2);
    expect(client?.queryMock.mock.calls[1]?.[0]).toBe('SELECT 1 AS v');
    expect(pool.totalCount).toBe(1);
    expect(pool.idleCount).toBe(1);
    await pool.end();
  });
});
