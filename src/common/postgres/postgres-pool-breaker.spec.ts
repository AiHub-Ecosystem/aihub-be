import {
  ControlledClocks,
  SHED,
  advance,
  clientOf,
  flush,
  holdAllSlotsAndOpen,
  holdVerification,
  installMonotonicClocks,
  metric,
  nonRetryable,
  outcomeOf,
  refusedError,
  settleHolders,
  startProbeCallback,
  syntheticResult,
  transition,
} from '../../../test/support/postgres/postgres-pool-monotonic.spec-support';
import {
  POSTGRES_ACQUISITION_TIMEOUT_MS,
  POSTGRES_CONNECT_TIMEOUT_MS,
} from './postgres-pool';
import {
  BREAKER_COOLDOWN_MS,
  PoolStarvationBreaker,
} from './postgres-pool-backoff';

describe('Postgres starvation breaker monotonic cooldown (#2167)', () => {
  it('measures cooldown by elapsed time with an injected clock, one probe', () => {
    let mono = 0;
    const states: string[] = [];
    const breaker = new PoolStarvationBreaker(
      (state) => states.push(state),
      () => mono,
      () => 0,
    );
    for (let i = 0; i < 5; i += 1) {
      breaker.failure(admitted(breaker));
    }
    expect(states).toContain('open');
    // Cooldown is measured with the injected elapsed clock: 999 ms is still
    // cooling down and the next millisecond admits exactly one probe.
    mono += 999;
    expect(breaker.admit()).toBeUndefined();
    mono += 1;
    admitted(breaker);
    expect(states).toContain('half_open');
    // Single half-open probe.
    expect(breaker.admit()).toBeUndefined();
  });

  it('uses the production monotonic default clock, immune to wall steps', () => {
    // No injected clock: the breaker must fall back to monotonicNow(). Under
    // fake timers performance.now advances with timer time while a spied
    // Date.now steps independently, so wall movement cannot open the probe.
    jest.useFakeTimers();
    const wallClock = { now: 5_000_000 };
    jest.spyOn(Date, 'now').mockImplementation(() => wallClock.now);
    const states: string[] = [];
    const breaker = new PoolStarvationBreaker(
      (state) => states.push(state),
      undefined,
      () => 0,
    );
    for (let i = 0; i < 5; i += 1) {
      breaker.failure(admitted(breaker));
    }
    expect(states).toContain('open');
    // 999 ms of elapsed time: still cooling down, whatever the wall does.
    jest.advanceTimersByTime(999);
    wallClock.now -= 60_000;
    expect(breaker.admit()).toBeUndefined();
    wallClock.now += 120_000;
    expect(breaker.admit()).toBeUndefined();
    // One more elapsed millisecond reaches the cooldown end exactly.
    jest.advanceTimersByTime(1);
    admitted(breaker);
    expect(states).toContain('half_open');
    expect(breaker.admit()).toBeUndefined();
    jest.useRealTimers();
    jest.restoreAllMocks();
  });
});

/** Admits a checkout and returns its generation, failing the test if shed. */
function admitted(breaker: PoolStarvationBreaker): number {
  const generation = breaker.admit();
  if (generation === undefined) throw new Error('expected an admission');
  return generation;
}

/**
 * Breaker outcome ownership (#2241) through the installed pg-pool.
 *
 * Every checkout below is admitted in a breaker generation. Opening the
 * breaker starts a new generation, so a checkout admitted before the open may
 * still serve its caller but its later success or failure must not change the
 * open state, the half-open probe, or the closed generation's failure streak.
 */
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

  it('keeps the breaker open when a pre-open checkout succeeds at 300 ms and sheds until 1,250 ms', async () => {
    const opensBefore = await metric(transition('open'));
    const closesBefore = await metric(transition('closed'));
    const shedBefore = await metric(SHED);
    const { transport, pool, holders } = await holdAllSlotsAndOpen(clocks);
    expect(await metric(transition('open'))).toBe(opensBefore + 1);

    // The pre-open handshake completes at 300 ms: its own caller may still be
    // served, but the stale success must not close the breaker.
    clocks.jumpMono(300);
    transport.clients[0]?.succeed();
    await flush();
    const firstHolder = holders[0];
    if (firstHolder === undefined) throw new Error('expected a holder');
    const served = clientOf(firstHolder);
    expect(await metric(transition('closed'))).toBe(closesBefore);

    const arrival = outcomeOf(pool.connect());
    await flush();
    expect(arrival.current).toMatchObject({ code: 'P2024' });
    // Shed, not queued: no new queue entry and no new handshake.
    expect(pool.waitingCount).toBe(0);
    expect(transport.clients).toHaveLength(6);
    expect(await metric(SHED)).toBe(shedBefore + 1);

    // The earliest probe is 1,250 ms (250 ms open + 1,000 ms minimum
    // cooldown), not the 300 ms stale handshake.
    clocks.jumpMono(POSTGRES_ACQUISITION_TIMEOUT_MS + BREAKER_COOLDOWN_MS - 1);
    const beforeBoundary = outcomeOf(pool.connect());
    await flush();
    expect(beforeBoundary.current).toMatchObject({ code: 'P2024' });
    expect(pool.waitingCount).toBe(0);

    await settleHolders(transport, holders, { from: 1, destroy: true });
    served.release();
    await pool.end();
  });

  it('admits one probe at the cooldown, keeps arrivals shed, and reopens when its slot wait expires', async () => {
    const opensBefore = await metric(transition('open'));
    const halvesBefore = await metric(transition('half_open'));
    const closesBefore = await metric(transition('closed'));
    const { transport, pool, holders } = await holdAllSlotsAndOpen(clocks);

    const cooldown = POSTGRES_ACQUISITION_TIMEOUT_MS + BREAKER_COOLDOWN_MS;
    clocks.jumpMono(cooldown);
    const probe = outcomeOf(pool.connect());
    const shed = outcomeOf(pool.connect());
    await flush();

    // The probe waits for a slot under the ordinary queue policy; the second
    // arrival is shed instead of becoming another probe.
    expect(probe.current).toBe('pending');
    expect(pool.waitingCount).toBe(1);
    expect(shed.current).toMatchObject({ code: 'P2024' });
    expect(await metric(transition('half_open'))).toBe(halvesBefore + 1);
    expect(transport.clients).toHaveLength(6);

    // Its own 250 ms wait is exact: 1,499 ms is eligible, 1,500 is not.
    clocks.jumpMono(cooldown + POSTGRES_ACQUISITION_TIMEOUT_MS - 1);
    await advance(POSTGRES_ACQUISITION_TIMEOUT_MS - 1);
    expect(probe.current).toBe('pending');
    clocks.jumpMono(cooldown + POSTGRES_ACQUISITION_TIMEOUT_MS);
    await advance(1);
    expect(probe.current).toMatchObject({ code: 'P2024' });
    // The terminal probe failure reopens the breaker.
    expect(await metric(transition('open'))).toBe(opensBefore + 2);

    // The new cooldown counts from that failure, so 2,499 ms still sheds.
    const secondCooldown =
      cooldown + POSTGRES_ACQUISITION_TIMEOUT_MS + BREAKER_COOLDOWN_MS;
    clocks.jumpMono(secondCooldown - 1);
    const stillShed = outcomeOf(pool.connect());
    await flush();
    expect(stillShed.current).toMatchObject({ code: 'P2024' });

    // The holders return their (stale) connections; the next probe reuses a
    // verified idle client, so it needs no new socket and no extra query.
    await settleHolders(transport, holders);
    expect(transport.clients).toHaveLength(6);

    clocks.jumpMono(secondCooldown);
    const recovered = outcomeOf(pool.connect());
    await jest.advanceTimersByTimeAsync(0);
    await flush();
    expect(recovered.current).not.toBe('pending');
    expect(await metric(transition('closed'))).toBe(closesBefore + 1);
    expect(transport.clients).toHaveLength(6);
    clientOf(recovered).release();
    await pool.end();
  });

  it('keeps one probe across retries and closes only after UTC verification', async () => {
    const closesBefore = await metric(transition('closed'));
    const { transport, pool, holders } = await holdAllSlotsAndOpen(clocks);
    // Keep two pre-open checkouts pending to deliver stale outcomes while the
    // probe is still verifying.
    await settleHolders(transport, holders, { from: 2, destroy: true });

    const cooldown = POSTGRES_ACQUISITION_TIMEOUT_MS + BREAKER_COOLDOWN_MS;
    clocks.jumpMono(cooldown);
    const probe = outcomeOf(pool.connect());
    await flush();
    const firstAttempt = transport.clients.at(-1);
    expect(firstAttempt).toBeDefined();
    expect(transport.clients).toHaveLength(7);

    // An intermediate failure keeps the checkout's authority; no second probe
    // is admitted and the still-pending probe does not reopen the breaker.
    clocks.jumpMono(cooldown + 10);
    firstAttempt?.fail(refusedError());
    await flush();
    clocks.jumpMono(cooldown + 20);
    await advance(10);
    expect(transport.clients).toHaveLength(8);
    const duringRetry = outcomeOf(pool.connect());
    await flush();
    expect(duringRetry.current).toMatchObject({ code: 'P2024' });

    // A connected retry cannot close the breaker before UTC verification.
    const retryAttempt = transport.clients.at(-1);
    if (retryAttempt === undefined) throw new Error('expected a retry');
    const verification = holdVerification(retryAttempt);
    clocks.jumpMono(cooldown + 30);
    retryAttempt.succeed();
    await flush();
    expect(retryAttempt.queryMock).toHaveBeenCalledTimes(1);
    expect(probe.current).toBe('pending');
    const whileVerifying = outcomeOf(pool.connect());
    await flush();
    expect(whileVerifying.current).toMatchObject({ code: 'P2024' });
    expect(await metric(transition('closed'))).toBe(closesBefore);

    // A stale pre-open failure cannot reopen the pending probe, and a stale
    // pre-open success cannot close the breaker in its place.
    clocks.jumpMono(cooldown + 35);
    transport.clients[1]?.fail(refusedError());
    await flush();
    expect(probe.current).toBe('pending');
    transport.clients[0]?.succeed();
    await flush();
    expect(await metric(transition('closed'))).toBe(closesBefore);

    clocks.jumpMono(cooldown + 40);
    verification.complete();
    await flush();
    expect(probe.current).not.toBe('pending');
    expect(await metric(transition('closed'))).toBe(closesBefore + 1);

    // Normal borrowing resumes after the successful probe.
    const after = outcomeOf(pool.connect());
    await flush();
    transport.clients.at(-1)?.succeed();
    await flush();
    expect(after.current).not.toBe('pending');
    clientOf(after).release();
    clientOf(probe).release();
    const staleSuccess = holders[0];
    if (staleSuccess === undefined) throw new Error('expected a holder');
    clientOf(staleSuccess).release();
    await pool.end();
  });

  it('lends a verified idle client to the queued probe just before its acquisition deadline', async () => {
    const closesBefore = await metric(transition('closed'));
    const { transport, pool, holders } = await holdAllSlotsAndOpen(clocks);
    clocks.jumpMono(1_250);
    const probe = outcomeOf(pool.connect());
    expect(pool.waitingCount).toBe(1);
    expect(pool.totalCount).toBe(6);
    clocks.jumpMono(1_499);
    transport.clients[0]?.succeed();
    await flush();
    const holder = holders[0];
    if (holder === undefined) throw new Error('expected a holder');
    clientOf(holder).release();
    await jest.advanceTimersByTimeAsync(0);
    await flush();
    expect(clientOf(probe)).toBe(transport.clients[0]);
    expect(pool.waitingCount).toBe(0);
    expect(pool.totalCount).toBe(6);
    expect(transport.clients).toHaveLength(6);
    expect(transport.clients[0]?.queryMock).toHaveBeenCalledTimes(1);
    expect(await metric(transition('closed'))).toBe(closesBefore + 1);
    clientOf(probe).release();
    await settleHolders(transport, holders, { from: 1 });
    await pool.end();
  });

  it.each(['connection', 'mismatch', 'query_failure'] as const)(
    'reopens on a terminal probe %s failure without replaying business work',
    async (reason) => {
      const opensBefore = await metric(transition('open'));
      const { transport, pool, holders } = await holdAllSlotsAndOpen(clocks);
      await settleHolders(transport, holders, { destroy: true });
      clocks.jumpMono(1_250);
      const probe = outcomeOf(pool.connect());
      const client = transport.clients.at(-1);
      if (client === undefined) throw new Error('expected a probe client');
      clocks.jumpMono(1_500);
      if (reason === 'connection') client.fail(nonRetryable());
      else {
        if (reason === 'mismatch')
          client.queryMock.mockResolvedValue(syntheticResult([{ utc: false }]));
        else
          client.queryMock.mockRejectedValue(new Error('verification failed'));
        client.succeed();
      }
      await flush();
      expect(probe.current).toMatchObject({
        code: reason === 'connection' ? '28P01' : '08006',
      });
      expect(await metric(transition('open'))).toBe(opensBefore + 2);
      expect(client.queryMock).toHaveBeenCalledTimes(
        reason === 'connection' ? 0 : 1,
      );
      const refused = outcomeOf(pool.query('SELECT 1 AS v'));
      await flush();
      expect(refused.current).toMatchObject({ code: 'P2024' });
      expect(pool.totalCount).toBe(0);
      await pool.end();
    },
  );

  it('ignores a probe connection completing at its attempt deadline and recovers next cycle', async () => {
    const opensBefore = await metric(transition('open'));
    const closesBefore = await metric(transition('closed'));
    const { transport, pool, cooldown, attempt, callback } =
      await startProbeCallback(clocks);
    expect(transport.clients).toHaveLength(7);

    // Withhold the expiry timer: the connection completes exactly when its
    // attempt budget lapses, so the probe is already settled.
    const expiry = cooldown + POSTGRES_CONNECT_TIMEOUT_MS;
    clocks.jumpMono(expiry);
    attempt.succeed();
    await flush();
    expect(callback).toHaveBeenCalledTimes(1);
    expect(callback.mock.calls[0]?.[0]).toMatchObject({ code: 'P2024' });
    expect(transport.removed.filter((entry) => entry === attempt)).toHaveLength(
      1,
    );
    expect(await metric(transition('open'))).toBe(opensBefore + 2);

    // The withheld expiry timer firing later must not settle or dispose again.
    await jest.advanceTimersByTimeAsync(POSTGRES_CONNECT_TIMEOUT_MS);
    expect(callback).toHaveBeenCalledTimes(1);
    expect(transport.removed.filter((entry) => entry === attempt)).toHaveLength(
      1,
    );

    // The next cooldown admits a fresh probe that recovers the pool.
    clocks.jumpMono(expiry + BREAKER_COOLDOWN_MS);
    const recovered = outcomeOf(pool.connect());
    await flush();
    transport.clients.at(-1)?.succeed();
    await flush();
    expect(recovered.current).not.toBe('pending');
    expect(await metric(transition('closed'))).toBe(closesBefore + 1);
    clientOf(recovered).release();
    await pool.end();
  });
});
