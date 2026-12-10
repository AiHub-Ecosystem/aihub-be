import { type PoolClient } from 'pg';

import {
  ControlledClocks,
  SHED,
  SyntheticClientImpl,
  advance,
  clientOf,
  createSyntheticTransport,
  flush,
  holdAllSlotsAndOpen,
  holdVerification,
  installMonotonicClocks,
  makePool,
  metric,
  nonRetryable,
  outcomeOf,
  refusedError,
  settleHolders,
  startProbeCallback,
  transition,
} from '../../../test/support/postgres/postgres-pool-monotonic.spec-support';
import {
  POSTGRES_ACQUISITION_TIMEOUT_MS,
  POSTGRES_CONNECT_TIMEOUT_MS,
} from './postgres-pool';
import { BREAKER_COOLDOWN_MS } from './postgres-pool-backoff';

describe('Postgres pool breaker outcome ownership (#2241)', () => {
  let clocks: ControlledClocks;

  beforeEach(() => {
    // Minimum cooldown (1,000 ms) and the shortest retry draws.
    clocks = installMonotonicClocks(0);
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('does not close the breaker when probe UTC verification completes after expiry', async () => {
    const opensBefore = await metric(transition('open'));
    const closesBefore = await metric(transition('closed'));
    const { transport, pool, cooldown, attempt, callback } =
      await startProbeCallback(clocks);
    const verification = holdVerification(attempt);
    clocks.jumpMono(cooldown + 10);
    attempt.succeed();
    await flush();
    expect(attempt.queryMock).toHaveBeenCalledTimes(1);

    // The attempt budget lapses while verification is still pending.
    clocks.jumpMono(cooldown + POSTGRES_CONNECT_TIMEOUT_MS);
    await advance(POSTGRES_CONNECT_TIMEOUT_MS);
    expect(callback).toHaveBeenCalledTimes(1);
    expect(callback.mock.calls[0]?.[0]).toMatchObject({ code: 'P2024' });
    expect(await metric(transition('open'))).toBe(opensBefore + 2);

    clocks.jumpMono(
      cooldown + POSTGRES_CONNECT_TIMEOUT_MS + BREAKER_COOLDOWN_MS,
    );
    const nextProbe = outcomeOf(pool.connect());
    verification.complete();
    await flush();
    expect(nextProbe.current).toBe('pending');
    expect(callback).toHaveBeenCalledTimes(1);
    expect(await metric(transition('closed'))).toBe(closesBefore);
    expect(transport.removed.filter((entry) => entry === attempt)).toHaveLength(
      1,
    );
    const shed = outcomeOf(pool.connect());
    await flush();
    expect(shed.current).toMatchObject({ code: 'P2024' });
    transport.clients.at(-1)?.succeed();
    await flush();
    expect(await metric(transition('closed'))).toBe(closesBefore + 1);
    transport.succeedAll();
    const borrowers = Array.from({ length: 5 }, () =>
      outcomeOf(pool.connect()),
    );
    await flush();
    const waiter = outcomeOf(pool.connect());
    await flush();
    expect(pool.totalCount).toBe(6);
    expect(pool.waitingCount).toBe(1);
    expect(waiter.current).toBe('pending');
    clientOf(nextProbe).release();
    await jest.advanceTimersByTimeAsync(0);
    await flush();
    clientOf(waiter).release();
    for (const borrower of borrowers) clientOf(borrower).release();
    expect(callback).toHaveBeenCalledTimes(1);
    expect(transport.removed.filter((entry) => entry === attempt)).toHaveLength(
      1,
    );
    await pool.end();
  });

  it('keeps stale outcomes out of a later generation failure streak and recovery', async () => {
    const opensBefore = await metric(transition('open'));
    const { transport, pool, holders } = await holdAllSlotsAndOpen(clocks);
    // Free four slots and keep two pre-open checkouts pending: one for a stale
    // success during the next streak, one for a stale failure after recovery.
    await settleHolders(transport, holders, { from: 1, to: 5, destroy: true });

    const cooldown = POSTGRES_ACQUISITION_TIMEOUT_MS + BREAKER_COOLDOWN_MS;
    clocks.jumpMono(cooldown);
    const firstProbe = outcomeOf(pool.connect());
    await flush();
    transport.clients.at(-1)?.succeed();
    await flush();
    expect(firstProbe.current).not.toBe('pending');

    // A stale pre-open failure arriving after recovery must not add to the
    // current generation's streak.
    clocks.jumpMono(cooldown + 5);
    transport.clients[5]?.fail(refusedError());
    await flush();
    expect(await metric(transition('open'))).toBe(opensBefore + 1);

    // Four terminal failures of checkouts admitted in the recovered
    // generation: with the stale failure ignored, the fifth still opens.
    for (let index = 0; index < 4; index += 1) {
      clocks.jumpMono(cooldown + 6 + index);
      const failed = outcomeOf(pool.connect());
      await flush();
      transport.clients.at(-1)?.fail(nonRetryable());
      await flush();
      expect(failed.current).toMatchObject({ code: '28P01' });
    }

    // A stale pre-open success must not reset the streak either.
    clocks.jumpMono(cooldown + 10);
    transport.clients[0]?.succeed();
    await flush();
    expect(await metric(transition('open'))).toBe(opensBefore + 1);
    clocks.jumpMono(cooldown + 11);
    const fifth = outcomeOf(pool.connect());
    await flush();
    transport.clients.at(-1)?.fail(nonRetryable());
    await flush();
    expect(fifth.current).toMatchObject({ code: '28P01' });
    expect(await metric(transition('open'))).toBe(opensBefore + 2);

    // Recover again and confirm normal borrowing resumes.
    const secondCooldown = cooldown + 11 + BREAKER_COOLDOWN_MS;
    clocks.jumpMono(secondCooldown);
    const secondProbe = outcomeOf(pool.connect());
    await flush();
    transport.clients.at(-1)?.succeed();
    await flush();
    expect(secondProbe.current).not.toBe('pending');

    clocks.jumpMono(secondCooldown + 10);
    const afterRecovery = outcomeOf(pool.connect());
    await flush();
    // Admitted and waiting for its own handshake, not shed.
    expect(afterRecovery.current).toBe('pending');
    transport.clients.at(-1)?.succeed();
    await flush();
    clientOf(afterRecovery).release();
    expect(await metric(transition('open'))).toBe(opensBefore + 2);

    clientOf(firstProbe).release();
    clientOf(secondProbe).release();
    const staleSuccess = holders[0];
    if (staleSuccess === undefined || staleSuccess.current === 'pending') {
      throw new Error('expected the stale success to be delivered');
    }
    clientOf(staleSuccess).release();
    await pool.end();
  });

  it('does not count a queue-overflow refusal toward the failure streak', async () => {
    const opensBefore = await metric(transition('open'));
    const shedBefore = await metric(SHED);
    const transport = createSyntheticTransport();
    // One slot and one queued borrower: the next arrival overflows.
    const pool = makePool(transport, 1);

    // Four terminal admitted failures leave the streak one short of opening.
    for (let index = 0; index < 4; index += 1) {
      clocks.jumpMono(10 * (index + 1));
      const failed = outcomeOf(pool.connect());
      await flush();
      transport.clients.at(-1)?.fail(nonRetryable());
      await flush();
      expect(failed.current).toMatchObject({ code: '28P01' });
    }

    // The fifth admitted checkout holds the slot while another one queues.
    clocks.jumpMono(50);
    const fifth = outcomeOf(pool.connect());
    const queued = outcomeOf(pool.connect());
    expect(pool.waitingCount).toBe(1);
    expect(queued.current).toBe('pending');

    // Overflow keeps the ordinary P2024 refusal and contributes nothing:
    // had it counted, this fifth failure would already have opened.
    const overflowed = outcomeOf(pool.connect());
    await flush();
    expect(overflowed.current).toMatchObject({ code: 'P2024' });
    expect(await metric(transition('open'))).toBe(opensBefore);
    expect(await metric(SHED)).toBe(shedBefore);

    // Only the real fifth terminal admitted failure opens and drains the queue.
    transport.clients.at(-1)?.fail(nonRetryable());
    await flush();
    expect(fifth.current).toMatchObject({ code: '28P01' });
    expect(await metric(transition('open'))).toBe(opensBefore + 1);
    expect(queued.current).toMatchObject({ code: 'P2024' });
    expect(await metric(SHED)).toBe(shedBefore + 1);

    // Arrivals during the cooldown are shed by the open breaker.
    clocks.jumpMono(60);
    const shedArrival = outcomeOf(pool.connect());
    await flush();
    expect(shedArrival.current).toMatchObject({ code: 'P2024' });
    expect(await metric(SHED)).toBe(shedBefore + 2);
    await pool.end();
  });

  it('does not admit a second probe when a shed callback re-enters connect()', async () => {
    const { transport, pool, holders } = await holdAllSlotsAndOpen(clocks);
    await settleHolders(transport, holders, { destroy: true });

    const cooldown = POSTGRES_ACQUISITION_TIMEOUT_MS + BREAKER_COOLDOWN_MS;
    clocks.jumpMono(cooldown);
    const order: string[] = [];
    let probeClient: PoolClient | undefined;
    pool.connect((error, client) => {
      order.push(error === undefined ? 'probe' : 'probe-refused');
      probeClient = client;
    });
    await flush();
    expect(transport.clients).toHaveLength(7);

    pool.connect((error) => {
      if (error === undefined) return;
      order.push('shed');
      // Re-entry happens synchronously inside the public refusal callback.
      pool.connect((reentryError) => {
        order.push(reentryError === undefined ? 'reentry' : 'reentry-refused');
      });
    });
    await flush();

    expect(transport.clients).toHaveLength(7);
    expect(order).toEqual(['shed', 'reentry-refused']);
    expect(pool.waitingCount).toBe(0);

    // The single probe settles and normal query borrowing resumes.
    transport.clients[6]?.succeed();
    await flush();
    expect(order).toEqual(['shed', 'reentry-refused', 'probe']);
    probeClient?.release();
    // Fake timers also hold pg-pool's nextTick idle hand-off, so drain it
    // before awaiting the borrowing query.
    const borrowed = pool.query<{ v: number }>('SELECT 1 AS v');
    await jest.advanceTimersByTimeAsync(1);
    const result = await borrowed;
    expect(result.rows).toEqual([{ utc: true, v: 1 }]);
    await pool.end();
  });

  it('does not replay a business statement or reopen a recovered breaker on its error', async () => {
    const opensBefore = await metric(transition('open'));
    const { transport, pool, holders } = await holdAllSlotsAndOpen(clocks);
    await settleHolders(transport, holders);
    clocks.jumpMono(1_250);
    const recovery = outcomeOf(pool.connect());
    await jest.advanceTimersByTimeAsync(0);
    await flush();
    const client = clientOf(recovery);
    if (!(client instanceof SyntheticClientImpl))
      throw new Error('expected a client');
    client.release();
    const error = refusedError();
    client.queryMock.mockRejectedValueOnce(error);
    const business = outcomeOf(
      pool.query('UPDATE synthetic_business SET value = 1'),
    );
    await jest.advanceTimersByTimeAsync(0);
    await flush();
    expect(business.current).toBe(error);
    expect(
      client.queryMock.mock.calls.filter(
        ([text]) => text === 'UPDATE synthetic_business SET value = 1',
      ),
    ).toHaveLength(1);
    expect(await metric(transition('open'))).toBe(opensBefore + 1);
    const next = outcomeOf(pool.connect());
    await jest.advanceTimersByTimeAsync(0);
    await flush();
    clientOf(next).release();
    await pool.end();
  });
});
