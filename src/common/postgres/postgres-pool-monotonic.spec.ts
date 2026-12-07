import { Logger } from '@nestjs/common';
import type { PoolClient, PoolConfig } from 'pg';

import { getMetrics } from '@/common/observability/metrics/metrics';
import {
  POSTGRES_ACQUISITION_TIMEOUT_MS,
  POSTGRES_CONNECT_TIMEOUT_MS,
  POSTGRES_RETRY_CEILING_MS,
  createPostgresPool,
} from './postgres-pool';
import { PoolStarvationBreaker } from './postgres-pool-backoff';

/**
 * Deterministic regressions for issue #2167 through the installed pg-pool.
 *
 * The pool under test is driven by a synthetic `Client` transport (the
 * `Client` seam pg-pool itself exposes), never by replacing
 * `Pool.prototype.connect`. Wall time (Date.now), monotonic elapsed time
 * (performance.now), and timer delivery (fake timers) are controlled
 * independently: a wall-clock step moves only the wall clock, monotonic
 * jumps move only elapsed time, and timer callbacks are only delivered when
 * the test advances fake timers, so a callback can be withheld past its due
 * instant while elapsed time shows the work is already expired.
 *
 * Harness facts that shape these tests (verified against pg-pool 8.x):
 * - The wrapper's queue cap equals its `max`; a `max: 2` pool holds one slot
 *   holder plus two queued borrowers.
 * - pg-pool serves an idle client to the next borrower without a new
 *   handshake. Tests that need a fresh handshake force destroy-on-release
 *   by leaving the synthetic client in a transaction (`T`), which the
 *   wrapper's guard destroys.
 * - A synthetic client completes exactly one connect, as a real socket does.
 * - Fake timers own both default clocks, so elapsed time is moved with the
 *   spied performance.now while timer delivery stays withheld until the test
 *   advances timers.
 */

type ConnectCallback = (error: Error | undefined) => void;

interface SyntheticClient {
  readonly id: number;
  destroyed: boolean;
  ended: boolean;
  transactionStatus: string;
  readonly connectionTimeoutMillis: number | undefined;
  readonly query: jest.Mock;
  readonly release: jest.Mock;
  readonly stream: { destroy: jest.Mock };
  connect(callback: ConnectCallback): void;
  succeed(): void;
  fail(error: Error): void;
  isConnected(): boolean;
  getTransactionStatus(): string;
  on(event: string, listener: (...args: never[]) => void): void;
  once(event: string, listener: (...args: never[]) => void): void;
  removeListener(event: string, listener: (...args: never[]) => void): void;
  emit(event: string, ...args: never[]): boolean;
  end(callback?: () => void): void;
  ref(): void;
  unref(): void;
}

interface SyntheticTransport {
  readonly clients: SyntheticClient[];
  readonly removed: SyntheticClient[];
  readonly Client: PoolConfig['Client'];
  succeedAll(): void;
}

const refusedError = (): Error =>
  Object.assign(new Error('connect ECONNREFUSED'), {
    code: 'ECONNREFUSED',
  });

function createSyntheticTransport(): SyntheticTransport {
  const clients: SyntheticClient[] = [];
  const removed: SyntheticClient[] = [];
  let succeedMode = false;

  class SyntheticClientImpl {
    readonly id: number;
    destroyed = false;
    ended = false;
    transactionStatus = 'I';
    readonly connectionTimeoutMillis: number | undefined;
    readonly query = jest.fn(function syntheticQuery(
      this: SyntheticClientImpl,
      ...args: unknown[]
    ): Promise<{ rows: Record<string, unknown>[] }> | undefined {
      const result = { rows: [{ utc: true, v: 1 }] };
      const callback = args[2];
      if (typeof callback === 'function') {
        const respond = callback as (
          error: Error | undefined,
          value: typeof result,
        ) => void;
        void Promise.resolve()
          .then(() => undefined)
          .then(() => {
            // oxlint-disable-next-line promise/no-callback-in-promise -- synthetic pg Client transport seam
            respond(undefined, result);
            return undefined;
          });
        return undefined;
      }
      return Promise.resolve(result);
    });
    readonly release = jest.fn<
      (error?: Error | boolean) => void,
      [Error | boolean | undefined]
    >();
    readonly stream = {
      destroy: jest.fn(function destroy(): void {
        // set in the constructor below
      }),
    };
    // pg-pool's connect timeout destroys client.connection.stream when a
    // connection object is present, exactly as on a real pg Client.
    readonly connection = { stream: this.stream };
    // pg-pool reads these on release; a healthy synthetic is queryable.
    readonly _queryable = true;
    readonly _ending = false;
    private connected = false;
    private connectCallback: ConnectCallback | undefined;
    private readonly listeners = new Map<
      string,
      Set<(...args: never[]) => void>
    >();

    constructor(config: PoolConfig) {
      this.id = clients.length + 1;
      this.connectionTimeoutMillis = config.connectionTimeoutMillis;
      this.stream.destroy.mockImplementation((): void => {
        this.destroyed = true;
      });
      clients.push(this as unknown as SyntheticClient);
    }

    connect(callback: ConnectCallback): void {
      this.connectCallback = callback;
      if (succeedMode) {
        // Native Promise delivery, not queueMicrotask: Jest fake timers fake
        // the global queueMicrotask, which would strand the callback. The
        // pg Client contract is callback-shaped, so driving it from a
        // promise is the seam itself, not an async misuse.
        // oxlint-disable-next-line promise/no-callback-in-promise -- synthetic pg Client transport seam
        void Promise.resolve().then(() => this.succeed());
      }
    }

    succeed(): void {
      this.connected = true;
      const callback = this.connectCallback;
      this.connectCallback = undefined;
      callback?.(undefined);
    }

    fail(error: Error): void {
      const callback = this.connectCallback;
      this.connectCallback = undefined;
      callback?.(error);
    }

    isConnected(): boolean {
      return this.connected;
    }

    getTransactionStatus(): string {
      return this.transactionStatus;
    }

    on(event: string, listener: (...args: never[]) => void): void {
      const set = this.listeners.get(event) ?? new Set();
      set.add(listener);
      this.listeners.set(event, set);
    }

    once(event: string, listener: (...args: never[]) => void): void {
      const wrapped = ((...args: never[]) => {
        this.removeListener(event, wrapped);
        listener(...args);
      }) as (...args: never[]) => void;
      this.on(event, wrapped);
    }

    removeListener(event: string, listener: (...args: never[]) => void): void {
      this.listeners.get(event)?.delete(listener);
    }

    emit(event: string, ...args: never[]): boolean {
      const set = this.listeners.get(event);
      if (set === undefined) return false;
      for (const listener of set) listener(...args);
      return true;
    }

    end(callback?: () => void): void {
      this.ended = true;
      if (!removed.includes(this as unknown as SyntheticClient)) {
        removed.push(this as unknown as SyntheticClient);
      }
      callback?.();
    }

    ref(): void {
      // noop for the synthetic transport
    }

    unref(): void {
      // noop for the synthetic transport
    }
  }

  return {
    clients,
    removed,
    Client: SyntheticClientImpl as never,
    succeedAll(): void {
      succeedMode = true;
    },
  };
}

/** Independent wall / monotonic clocks; fake timers deliver callbacks. */
class ControlledClocks {
  wall = 1_000_000;
  mono = 0;

  install(): this {
    jest.spyOn(Date, 'now').mockImplementation(() => this.wall);
    jest.spyOn(performance, 'now').mockImplementation(() => this.mono);
    return this;
  }

  /** Moves only the wall clock, as an NTP step would. */
  stepWall(deltaMs: number): void {
    this.wall += deltaMs;
  }

  /** Moves monotonic elapsed time without delivering any timer callback. */
  jumpMono(toMs: number): void {
    this.mono = toMs;
  }
}

async function flush(turns = 20): Promise<void> {
  for (let turn = 0; turn < turns; turn += 1) await Promise.resolve();
}

/** Advances fake timers in 1 ms steps, flushing microtasks between steps. */
async function advance(ms: number): Promise<void> {
  for (let elapsed = 0; elapsed < ms; elapsed += 1) {
    jest.advanceTimersByTime(1);
    await Promise.resolve();
  }
  await flush();
}

function outcomeOf<T>(pending: Promise<T>): { current: unknown } {
  const box: { current: unknown } = { current: 'pending' };
  void pending.then(
    (value) => {
      box.current = value;
      return box.current;
    },
    (error: unknown) => {
      box.current = error;
      return box.current;
    },
  );
  return box;
}

async function metricLine(prefix: string): Promise<string | undefined> {
  const payload = await getMetrics();
  return payload.split('\n').find((candidate) => candidate.startsWith(prefix));
}

describe('Postgres pool monotonic deadlines (#2167)', () => {
  let clocks: ControlledClocks;

  beforeEach(() => {
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    // Longest backoff draws keep the schedule deterministic here.
    jest.spyOn(Math, 'random').mockReturnValue(0.999);
    jest.useFakeTimers();
    clocks = new ControlledClocks().install();
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  function reinstallClocks(): void {
    jest.restoreAllMocks();
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    jest.spyOn(Math, 'random').mockReturnValue(0.999);
    clocks = new ControlledClocks().install();
  }

  function makePool(transport: SyntheticTransport, max = 1) {
    return createPostgresPool('integration-test', {
      max,
      Client: transport.Client,
      connectionTimeoutMillis: POSTGRES_CONNECT_TIMEOUT_MS,
    });
  }

  /** Holds the next UTC verification query pending until completed by the test. */
  function holdVerification(client: SyntheticClient): {
    complete: () => void;
  } {
    let completeVerification:
      | ((value: { rows: { utc: boolean }[] }) => void)
      | undefined;
    client.query.mockImplementationOnce(
      () =>
        new Promise<{ rows: { utc: boolean }[] }>((resolve) => {
          completeVerification = resolve;
        }),
    );
    return {
      complete: () => completeVerification?.({ rows: [{ utc: true }] }),
    };
  }

  /** Fails the first attempt at 80 ms; the deterministic retry starts at 110 ms. */
  async function failFirstThenRetry(
    transport: SyntheticTransport,
  ): Promise<void> {
    clocks.jumpMono(80);
    transport.clients[0]?.fail(refusedError());
    await flush();
    clocks.jumpMono(110);
    await advance(30);
    expect(transport.clients).toHaveLength(2);
  }

  it('does not extend the retry ceiling after a backward wall step before retry', async () => {
    const transport = createSyntheticTransport();
    const pool = makePool(transport);
    const outcome = outcomeOf(pool.connect());

    // First attempt fails at elapsed 100 ms; deterministic retry at 110 ms
    // (longest first backoff draw is 30 ms, so fail at 80 ms to land the
    // retry at 110 ms with 890 ms of ceiling remaining).
    clocks.jumpMono(80);
    transport.clients[0]?.fail(refusedError());
    await flush();
    clocks.stepWall(-5_000);
    clocks.jumpMono(110);
    await advance(30);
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
    (outcome.current as PoolClient).release();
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
    reinstallClocks();
    const lateTransport = createSyntheticTransport();
    const latePool = makePool(lateTransport);
    const lateOutcome = outcomeOf(latePool.connect());
    clocks.jumpMono(215);
    lateTransport.clients[0]?.fail(refusedError());
    await flush();
    clocks.jumpMono(270);
    await advance(30);
    expect(lateOutcome.current).toMatchObject({ code: 'P2024' });
    // No second driver connection was started for the expired retry.
    expect(lateTransport.clients).toHaveLength(1);
    // The held slot came back exactly once: with max=1 the capacity is
    // provably reusable by a later borrower, which succeeds through a
    // fresh physical client (a leaked active counter would strand it in
    // the wrapper queue, and a double release would corrupt the count).
    lateTransport.succeedAll();
    const recovered = await latePool.connect();
    recovered.release();
    expect(lateTransport.clients).toHaveLength(2);
    expect(latePool.totalCount).toBe(1);
    await latePool.end();
  });

  it('refuses a retry executed exactly at the 250 ms admission deadline without a handshake', async () => {
    const transport = createSyntheticTransport();
    const pool = makePool(transport);
    const outcome = outcomeOf(pool.connect());

    // Failure at 215 ms schedules the retry for 245 ms, inside the window;
    // execution resumes exactly at the 250 ms admission deadline, where
    // equality means expired: no driver connection starts.
    clocks.jumpMono(215);
    transport.clients[0]?.fail(refusedError());
    await flush();
    clocks.jumpMono(POSTGRES_ACQUISITION_TIMEOUT_MS);
    await advance(30);
    expect(outcome.current).toMatchObject({ code: 'P2024' });
    expect(transport.clients).toHaveLength(1);
    await pool.end();
  });

  it('refuses a retry connection completing at exactly 1000 ms and after, disposing it once', async () => {
    for (const completeAt of [POSTGRES_RETRY_CEILING_MS, 1_005]) {
      reinstallClocks();
      const transport = createSyntheticTransport();
      const pool = makePool(transport);
      const outcome = outcomeOf(pool.connect());

      await failFirstThenRetry(transport);

      // Withhold the expiry timer: jump monotonic time to the completion
      // instant, then let the synthetic transport report success first.
      clocks.jumpMono(completeAt);
      transport.clients[1]?.succeed();
      await flush();

      expect(outcome.current).toMatchObject({ code: 'P2024' });
      // The late physical client was disposed through pg-pool, never lent,
      // and no business/verification query ran on it.
      expect(transport.removed).toContain(transport.clients[1]);
      expect(transport.clients[1]?.query).not.toHaveBeenCalled();

      transport.succeedAll();
      const recovered = await pool.connect();
      recovered.release();
      await pool.end();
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
    const borrowed = holderA.current as PoolClient | undefined;
    expect(borrowed).toBeDefined();
    borrowed?.release();
    await flush();

    expect(expiredWaiter.current).toMatchObject({ code: 'P2024' });
    expect(eligibleWaiter.current).toBe('pending');
    // No handshake was started for the expired waiter; the eligible one got
    // exactly one new physical client.
    expect(transport.clients).toHaveLength(3);
    transport.clients.at(-1)?.succeed();
    await flush();
    expect(eligibleWaiter.current).not.toBe('pending');
    (eligibleWaiter.current as PoolClient).release();
    transport.clients[1]?.succeed();
    await flush();
    (holderB.current as PoolClient).release();
    await pool.end();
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
    (holderA.current as PoolClient).release();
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

    (eligible1.current as PoolClient).release();
    await flush();
    // The eligible waiter's slot is reusable: the newcomer is promoted by
    // the wrapper and borrows without exceeding capacity. pg-pool may hand
    // it the just-released idle client, so assert promotion (waitingCount
    // drains) and successful settlement rather than a fourth handshake.
    expect(pool.waitingCount).toBe(1);
    // pg-pool pulses its internal queue on nextTick after an idle release;
    // advanceTimersByTimeAsync drains that queue between timer turns.
    const advanceAsync =
      jest.advanceTimersByTimeAsync ??
      (async (ms: number) => jest.advanceTimersByTime(ms));
    await advanceAsync(0);
    await flush();
    expect(order).toEqual([
      'expired',
      'newcomer-started',
      'eligible1',
      'eligible2',
    ]);
    (eligible2.current as PoolClient).release();
    await flush();
    expect(pool.waitingCount).toBe(0);
    await advanceAsync(0);
    await flush();
    if (newcomer?.current === 'pending') {
      transport.clients.at(-1)?.succeed();
      await flush();
    }
    expect(newcomer?.current).not.toBe('pending');
    const newcomerClient = newcomer?.current as PoolClient;
    expect(newcomerClient).toBeDefined();
    newcomerClient.release();
    transport.clients[1]?.succeed();
    await flush();
    (holderB.current as PoolClient).release();
    transport.clients[2]?.succeed();
    await flush();
    (holderC.current as PoolClient).release();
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
    (holderA.current as PoolClient).release();
    await flush();

    expect(waiter.current).toMatchObject({ code: 'P2024' });
    // Destroy-on-release removed the holder; no new handshake was started
    // for the expired waiter.
    expect(transport.clients).toHaveLength(2);
    transport.clients[1]?.succeed();
    await flush();
    (holderB.current as PoolClient).release();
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
    (second.current as PoolClient).release();

    // The first borrower is still in flight; completing it also succeeds.
    transport.clients[0]?.succeed();
    await flush();
    expect(first.current).not.toBe('pending');
    (first.current as PoolClient).release();
    await pool.end();
  });

  it('keeps the queue wait and first-handshake budgets separate at slot acquisition', async () => {
    const transport = createSyntheticTransport();
    // max=1 serializes borrowers: the second waits for the slot.
    const pool = makePool(transport, 1);
    const first = outcomeOf(pool.connect());
    const second = outcomeOf(pool.connect());
    expect(pool.waitingCount).toBe(1);

    // Release the holder at elapsed 249 ms (inside the waiter's 250 ms
    // queue budget). pg-pool hands the waiter an idle client, so complete
    // that handshake 1500 ms later: the 3 s budget from acquisition allows
    // it, and it is not cut at the 1 s retry ceiling.
    clocks.jumpMono(249);
    const holder = transport.clients[0];
    if (holder !== undefined) holder.transactionStatus = 'T';
    transport.clients[0]?.succeed();
    await flush();
    (first.current as PoolClient).release();
    await flush();
    expect(transport.clients.length).toBeGreaterThanOrEqual(2);
    expect(transport.clients.at(-1)?.connectionTimeoutMillis).toBe(
      POSTGRES_CONNECT_TIMEOUT_MS,
    );

    clocks.jumpMono(249 + 1_500);
    transport.clients.at(-1)?.succeed();
    await flush();
    expect(second.current).not.toBe('pending');
    expect(second.current).not.toMatchObject({ code: 'P2024' });
    (second.current as PoolClient).release();
    await pool.end();
  });

  it('measures retry latency by elapsed time despite wall steps', async () => {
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
      beforeSumLine === undefined ? 0 : Number(beforeSumLine.split(' ').at(-1));
    const outcome = outcomeOf(pool.connect());

    clocks.jumpMono(80);
    transport.clients[0]?.fail(refusedError());
    await flush();
    clocks.jumpMono(110);
    await advance(30);
    // Retry attempt runs 100 ms of elapsed time while the wall clock steps
    // backward by 5 s: latency must observe 0.1 s, not a negative or
    // 5-second duration.
    clocks.jumpMono(210);
    clocks.stepWall(-5_000);
    transport.clients[1]?.succeed();
    await flush();

    expect(outcome.current).not.toBe('pending');
    (outcome.current as PoolClient).release();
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
  });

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
      const outcome = outcomeOf(pool.connect());
      if (kind === 'retry') await failFirstThenRetry(transport);
      const client =
        kind === 'retry' ? transport.clients[1] : transport.clients[0];
      expect(client).toBeDefined();
      const verification = holdVerification(client as SyntheticClient);
      // First attempts acquired their slot at 0 ms (3 s bound); retries share
      // the 1 s ceiling from request creation. Expiry delivery is withheld.
      clocks.jumpMono(connectAt);
      client?.succeed();
      await flush();
      expect(client?.query).toHaveBeenCalledTimes(1);
      clocks.jumpMono(completeAt);
      verification.complete();
      await flush();
      expect(outcome.current).toMatchObject({ code: 'P2024' });
      expect(transport.removed).toContain(client);
      expect(
        transport.removed.filter((entry) => entry === client),
      ).toHaveLength(1);
      transport.succeedAll();
      const recovered = await pool.connect();
      recovered.release();
      await pool.end();
    },
  );

  it('settles a UTC verification expiring by timer and ignores its later completion exactly once', async () => {
    const transport = createSyntheticTransport();
    const pool = makePool(transport);
    const outcome = outcomeOf(pool.connect());
    const client = transport.clients[0];
    expect(client).toBeDefined();
    const verification = holdVerification(client as SyntheticClient);
    client?.succeed();
    await flush();
    expect(client?.query).toHaveBeenCalledTimes(1);
    // Deliver the 3 s expiry timer: settlement and disposal happen once.
    clocks.jumpMono(POSTGRES_CONNECT_TIMEOUT_MS);
    await advance(POSTGRES_CONNECT_TIMEOUT_MS);
    expect(outcome.current).toMatchObject({ code: 'P2024' });
    expect(transport.removed.filter((entry) => entry === client)).toHaveLength(
      1,
    );
    // The verification query completing after settlement must not re-settle,
    // re-dispose, or lend the connection.
    verification.complete();
    await flush();
    expect(outcome.current).toMatchObject({ code: 'P2024' });
    expect(transport.removed.filter((entry) => entry === client)).toHaveLength(
      1,
    );
    transport.succeedAll();
    const recovered = await pool.connect();
    recovered.release();
    await pool.end();
  });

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
    expect(client?.query).toHaveBeenCalledWith(
      'SELECT 1 AS v',
      undefined,
      expect.any(Function),
    );
    expect(pool.totalCount).toBe(1);
    expect(pool.idleCount).toBe(1);
    await pool.end();
  });
});

describe('Postgres starvation breaker monotonic cooldown (#2167)', () => {
  it('measures cooldown by elapsed time with an injected clock, one probe', () => {
    let mono = 0;
    let wall = 1_000_000;
    const states: string[] = [];
    const breaker = new PoolStarvationBreaker(
      (state) => states.push(state),
      () => mono,
      () => 0,
    );
    for (let i = 0; i < 5; i += 1) {
      expect(breaker.admit()).toBe(true);
      breaker.failure();
    }
    expect(states).toContain('open');
    // The breaker reads only the injected monotonic clock, so wall steps in
    // either direction cannot move probe eligibility across the cooldown.
    wall -= 60_000;
    mono += 999;
    expect(breaker.admit()).toBe(false);
    wall += 120_000;
    mono += 1;
    expect(breaker.admit()).toBe(true);
    expect(states).toContain('half_open');
    // Single half-open probe.
    expect(breaker.admit()).toBe(false);
    expect(wall).toBeGreaterThan(0);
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
      expect(breaker.admit()).toBe(true);
      breaker.failure();
    }
    expect(states).toContain('open');
    // 999 ms of elapsed time: still cooling down, whatever the wall does.
    jest.advanceTimersByTime(999);
    wallClock.now -= 60_000;
    expect(breaker.admit()).toBe(false);
    wallClock.now += 120_000;
    expect(breaker.admit()).toBe(false);
    // One more elapsed millisecond reaches the cooldown end exactly.
    jest.advanceTimersByTime(1);
    expect(breaker.admit()).toBe(true);
    expect(states).toContain('half_open');
    expect(breaker.admit()).toBe(false);
    jest.useRealTimers();
    jest.restoreAllMocks();
  });
});
