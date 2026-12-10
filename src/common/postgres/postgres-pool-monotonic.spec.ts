import {
  ControlledClocks,
  advance,
  assertSlotReturnedExactlyOnce,
  clientOf,
  createSyntheticTransport,
  failFirstThenRetry,
  flush,
  installMonotonicClocks,
  makePool,
  outcomeOf,
  refusedError,
  reinstallMonotonicClocks,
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

  it('does not extend the retry ceiling after a backward wall step before retry', async () => {
    const transport = createSyntheticTransport();
    const pool = makePool(transport);
    const outcome = outcomeOf(pool.connect());

    // Original reproduction: first failure at elapsed 100 ms, deterministic
    // 10 ms backoff, retry at 110 ms with 890 ms of ceiling remaining.
    jest.spyOn(Math, 'random').mockReturnValue(0);
    clocks.jumpMono(100);
    transport.clients[0]?.fail(refusedError());
    await flush();
    clocks.stepWall(-5_000);
    clocks.jumpMono(110);
    await advance(10);
    clocks.stepWall(5_000);

    expect(transport.clients).toHaveLength(2);
    expect(transport.clients[1]?.connectionTimeoutMillis).toBe(890);

    clocks.jumpMono(999);
    await advance(889);
    expect(outcome.current).toBe('pending');

    clocks.jumpMono(1_000);
    await advance(1);
    expect(outcome.current).toMatchObject({ code: 'P2024' });

    // pg-pool's own timer fired with the wrapper's at the ceiling: it
    // destroyed the connecting socket. Delivering the driver's timeout
    // callback then removes the physical client and returns the slot once.
    expect(transport.clients[1]?.destroyed).toBe(true);
    transport.clients[1]?.fail(
      new Error('Connection terminated due to connection timeout'),
    );
    await flush();
    expect(pool.totalCount).toBe(0);

    transport.succeedAll();
    const recovered = await pool.connect();
    recovered.release();
    expect(transport.clients.length).toBeGreaterThan(2);
    await pool.end();
  });

  it('ignores forward and backward steps after retry timers are armed', async () => {
    const transport = createSyntheticTransport();
    const pool = makePool(transport);
    const outcome = outcomeOf(pool.connect());

    clocks.jumpMono(80);
    transport.clients[0]?.fail(refusedError());
    await flush();
    clocks.jumpMono(110);
    await advance(30);
    // Retry timer is armed with 890 ms remaining. Wall steps now must not
    // move the elapsed deadline in either direction.
    clocks.stepWall(-60_000);
    clocks.stepWall(120_000);
    clocks.jumpMono(999);
    await advance(889);
    expect(outcome.current).toBe('pending');
    clocks.jumpMono(1_000);
    await advance(1);
    expect(outcome.current).toMatchObject({ code: 'P2024' });
    // The wrapper settled at the ceiling; the driver's timeout callback
    // returns the held slot exactly once and lets the pool end.
    transport.clients[1]?.fail(
      new Error('Connection terminated due to connection timeout'),
    );
    await flush();
    expect(pool.totalCount).toBe(0);
    await pool.end();
  });

  it('does not prematurely refuse a retry after a forward wall step before retry', async () => {
    const transport = createSyntheticTransport();
    const pool = makePool(transport);
    const outcome = outcomeOf(pool.connect());

    // First attempt fails at elapsed 80 ms. A 60 s forward wall step before
    // the retry is scheduled must not make the elapsed budgets look spent:
    // the retry at 110 ms still gets its 890 ms ceiling remainder and an
    // otherwise eligible connection is lent.
    clocks.jumpMono(80);
    transport.clients[0]?.fail(refusedError());
    await flush();
    clocks.stepWall(60_000);
    clocks.jumpMono(110);
    await advance(30);
    expect(transport.clients).toHaveLength(2);
    expect(transport.clients[1]?.connectionTimeoutMillis).toBe(890);

    clocks.jumpMono(210);
    transport.clients[1]?.succeed();
    await flush();
    expect(outcome.current).not.toBe('pending');
    expect(outcome.current).not.toMatchObject({ code: 'P2024' });
    clientOf(outcome).release();
    await pool.end();
  });

  it('admits a retry just before 250 ms and refuses one executed at 270 ms without a handshake', async () => {
    // Just inside: failure at 215 ms + longest backoff 30 ms = retry at 245 ms.
    const insideTransport = createSyntheticTransport();
    const insidePool = makePool(insideTransport);
    const insideOutcome = outcomeOf(insidePool.connect());
    clocks.jumpMono(215);
    insideTransport.clients[0]?.fail(refusedError());
    await flush();
    clocks.jumpMono(245);
    await advance(30);
    expect(insideTransport.clients).toHaveLength(2);
    expect(insideOutcome.current).toBe('pending');
    insideTransport.clients[1]?.fail(refusedError());
    await flush();
    await insidePool.end();

    // Late execution: the retry timer fires at 245 ms in timer time, but
    // monotonic elapsed time is already 270 ms when execution resumes.
    clocks = reinstallMonotonicClocks();
    const lateTransport = createSyntheticTransport();
    const latePool = makePool(lateTransport);
    let lateCallbacks = 0;
    let lateError: unknown;
    latePool.connect((error) => {
      lateCallbacks += 1;
      lateError = error;
    });
    clocks.jumpMono(215);
    lateTransport.clients[0]?.fail(refusedError());
    await flush();
    clocks.jumpMono(270);
    await advance(30);
    // The public callback fires once, not again through a second settlement.
    expect(lateCallbacks).toBe(1);
    expect(lateError).toMatchObject({ code: 'P2024' });
    // No second driver connection was started for the expired retry.
    expect(lateTransport.clients).toHaveLength(1);
    await assertSlotReturnedExactlyOnce(latePool, lateTransport);
  });

  it('refuses a retry executed exactly at the 250 ms admission deadline without a handshake', async () => {
    const transport = createSyntheticTransport();
    const pool = makePool(transport);
    let callbacks = 0;
    let refusal: unknown;
    pool.connect((error) => {
      callbacks += 1;
      refusal = error;
    });

    // Failure at 215 ms schedules the retry for 245 ms, inside the window;
    // execution resumes exactly at the 250 ms admission deadline, where
    // equality means expired: no driver connection starts.
    clocks.jumpMono(215);
    transport.clients[0]?.fail(refusedError());
    await flush();
    clocks.jumpMono(POSTGRES_ACQUISITION_TIMEOUT_MS);
    await advance(30);
    expect(callbacks).toBe(1);
    expect(refusal).toMatchObject({ code: 'P2024' });
    expect(transport.clients).toHaveLength(1);
    await assertSlotReturnedExactlyOnce(pool, transport);
  });

  it('refuses a retry connection completing at exactly 1000 ms and after, disposing it once', async () => {
    for (const completeAt of [POSTGRES_RETRY_CEILING_MS, 1_005]) {
      clocks = reinstallMonotonicClocks();
      const transport = createSyntheticTransport();
      const pool = makePool(transport);
      let callbacks = 0;
      let refusal: unknown;
      pool.connect((error) => {
        callbacks += 1;
        refusal = error;
      });

      await failFirstThenRetry(transport, clocks);

      // Withhold the expiry timer: jump monotonic time to the completion
      // instant, then let the synthetic transport report success first.
      clocks.jumpMono(completeAt);
      transport.clients[1]?.succeed();
      await flush();

      expect(callbacks).toBe(1);
      expect(refusal).toMatchObject({ code: 'P2024' });
      // The late physical client was disposed through pg-pool, never lent,
      // and no business/verification query ran on it.
      expect(transport.removed).toContain(transport.clients[1]);
      expect(transport.clients[1]?.queryMock).not.toHaveBeenCalled();

      // A withheld expiry timer firing after settlement must not deliver a
      // second public callback.
      await jest.advanceTimersByTimeAsync(POSTGRES_CONNECT_TIMEOUT_MS);
      expect(callbacks).toBe(1);
      await assertSlotReturnedExactlyOnce(pool, transport);
      expect(callbacks).toBe(1);
    }
  });

  it('refuses an expired queued waiter without a handshake and promotes the next eligible waiter in FIFO order', async () => {
    const transport = createSyntheticTransport();
    // max=2: two slot holders plus two queued borrowers (queue cap = max).
    const pool = makePool(transport, 2);
    const holderA = outcomeOf(pool.connect());
    const holderB = outcomeOf(pool.connect());
    const expiredWaiter = outcomeOf(pool.connect());
    clocks.jumpMono(100);
    const eligibleWaiter = outcomeOf(pool.connect());
    expect(pool.waitingCount).toBe(2);

    // Elapsed 270 ms with expiry timers withheld: releasing a slot must
    // refuse the expired waiter (deadline 250 ms) without a handshake and
    // promote the still-eligible one (deadline 350 ms) in FIFO order.
    // The holder is left in a transaction so its release destroys it and
    // the promoted borrower needs a fresh handshake.
    clocks.jumpMono(270);
    const firstHolder = transport.clients[0];
    expect(firstHolder).toBeDefined();
    if (firstHolder !== undefined) firstHolder.transactionStatus = 'T';
    firstHolder?.succeed();
    await flush();
    const borrowed = holderA.current;
    expect(borrowed).toBeDefined();
    clientOf({ current: borrowed }).release();
    await flush();

    expect(expiredWaiter.current).toMatchObject({ code: 'P2024' });
    expect(eligibleWaiter.current).toBe('pending');
    // No handshake was started for the expired waiter; the eligible one got
    // exactly one new physical client.
    expect(transport.clients).toHaveLength(3);
    transport.clients.at(-1)?.succeed();
    await flush();
    expect(eligibleWaiter.current).not.toBe('pending');
    clientOf(eligibleWaiter).release();
    transport.clients[1]?.succeed();
    await flush();
    clientOf(holderB).release();
    await pool.end();
  });
});
