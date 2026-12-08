import { PassThrough } from 'node:stream';
import { Logger } from '@nestjs/common';
import {
  Client,
  type PoolClient,
  type PoolConfig,
  type QueryArrayConfig,
  type QueryArrayResult,
  type QueryConfig,
  type QueryConfigValues,
  type QueryResult,
  type QueryResultRow,
  type Submittable,
  type TransactionStatus,
} from 'pg';

import { getMetrics } from '@/common/observability/metrics/metrics';
import {
  POSTGRES_ACQUISITION_TIMEOUT_MS,
  POSTGRES_CONNECT_TIMEOUT_MS,
  POSTGRES_RETRY_CEILING_MS,
  createPostgresPool,
} from './postgres-pool';
import {
  BREAKER_COOLDOWN_MS,
  PoolStarvationBreaker,
} from './postgres-pool-backoff';

/** A socket PassThrough with the ref/unref surface pg's Connection calls. */
class SyntheticSocket extends PassThrough {
  destroyCount = 0;
  override destroy(error?: Error): this {
    this.destroyCount += 1;
    return super.destroy(error);
  }
  ref(): this {
    return this;
  }
  unref(): this {
    return this;
  }
}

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
 *
 * The transport seam is compiler-checked: `SyntheticClientImpl` extends the
 * real `pg` `Client`, takes its `ClientConfig`, and is handed to pg-pool as
 * `PoolConfig['Client']` without any cast. Only the socket, query, and
 * connect completion are synthetic; pg-pool disposal, release, and queueing
 * run the installed driver code. Internal driver fields pg-pool reads
 * (`_queryable`, `_ending`) stay inherited from the real `Client`.
 */

type ConnectCallback = (err: Error | null, client?: Client) => void;
interface SyntheticTransport {
  readonly clients: SyntheticClientImpl[];
  readonly removed: SyntheticClientImpl[];
  readonly Client: new (config?: PoolConfig) => SyntheticClientImpl;
  succeedAll(): void;
}

const refusedError = (): Error =>
  Object.assign(new Error('connect ECONNREFUSED'), {
    code: 'ECONNREFUSED',
  });

/** Registry a synthetic instance records itself in; bound at construction. */
interface SyntheticRegistry {
  clients: SyntheticClientImpl[];
  removed: SyntheticClientImpl[];
  succeedMode: boolean;
}

type SyntheticResult = QueryResult<QueryResultRow>;
const syntheticResult = (rows: QueryResultRow[]): SyntheticResult => ({
  rows,
  command: 'SELECT',
  rowCount: rows.length,
  oid: 0,
  fields: [],
});

class SyntheticClientImpl extends Client {
  declare release: PoolClient['release'];
  readonly id: number;
  ended = false;
  transactionStatus: TransactionStatus = 'I';
  readonly connectionTimeoutMillis: number | undefined;
  readonly queryMock = jest.fn<
    Promise<QueryResult<QueryResultRow>>,
    [unknown]
  >();
  readonly registry: SyntheticRegistry;
  private queryHold: ((value: QueryResult<QueryResultRow>) => void) | null =
    null;
  private queryHeld = false;
  private connectCallback: ConnectCallback | undefined;
  private readonly socket: SyntheticSocket;

  constructor(config: PoolConfig = {}, registry: SyntheticRegistry) {
    const socket = new SyntheticSocket();
    super({ ...config, stream: () => socket });
    this.socket = socket;
    this.registry = registry;
    this.id = registry.clients.length + 1;
    this.connectionTimeoutMillis = config.connectionTimeoutMillis;
    registry.clients.push(this);
    this.queryMock.mockImplementation(
      (...args: unknown[]): Promise<QueryResult<QueryResultRow>> => {
        void args;
        if (this.queryHeld) {
          return new Promise<QueryResult<QueryResultRow>>((resolve) => {
            this.queryHold = resolve;
          });
        }
        return Promise.resolve(syntheticResult([{ utc: true, v: 1 }]));
      },
    );
  }

  /** Whether pg-pool's connect timeout destroyed this client's socket. */
  get destroyed(): boolean {
    return this.socket.destroyCount > 0;
  }

  override connect(): Promise<this>;
  override connect(callback: ConnectCallback): void;
  override connect(callback?: ConnectCallback): Promise<this> | void {
    if (callback === undefined) return Promise.resolve(this);
    this.connectCallback = callback;
    if (this.registry.succeedMode) {
      // Native Promise delivery: Jest fake timers fake queueMicrotask.
      // oxlint-disable-next-line promise/no-callback-in-promise -- synthetic pg Client transport seam
      void Promise.resolve().then(() => this.succeed());
    }
    return;
  }

  succeed(): void {
    const callback = this.connectCallback;
    this.connectCallback = undefined;
    callback?.(null, this);
  }

  fail(error: Error): void {
    const callback = this.connectCallback;
    this.connectCallback = undefined;
    callback?.(error);
  }

  holdNextQuery(): void {
    this.queryHeld = true;
    this.queryHold = null;
  }

  completeQuery(): void {
    const resolve = this.queryHold;
    this.queryHold = null;
    this.queryHeld = false;
    resolve?.(syntheticResult([{ utc: true }]));
  }

  override query<T extends Submittable>(queryStream: T): T;
  override query<R extends unknown[] = unknown[], I = unknown[]>(
    queryConfig: QueryArrayConfig<I>,
    values?: QueryConfigValues<I>,
  ): Promise<QueryArrayResult<R>>;
  override query<R extends QueryResultRow = QueryResultRow, I = unknown>(
    queryConfig: QueryConfig<I>,
  ): Promise<QueryResult<R>>;
  override query<R extends QueryResultRow = QueryResultRow, I = unknown[]>(
    queryTextOrConfig: string | QueryConfig<I>,
    values?: QueryConfigValues<I>,
  ): Promise<QueryResult<R>>;
  override query<R extends unknown[] = unknown[], I = unknown[]>(
    queryConfig: QueryArrayConfig<I>,
    callback: (err: Error, result: QueryArrayResult<R>) => void,
  ): void;
  override query<R extends QueryResultRow = QueryResultRow, I = unknown[]>(
    queryTextOrConfig: string | QueryConfig<I>,
    callback: (err: Error, result: QueryResult<R>) => void,
  ): void;
  override query<R extends QueryResultRow = QueryResultRow, I = unknown[]>(
    queryText: string,
    values: QueryConfigValues<I>,
    callback: (err: Error, result: QueryResult<R>) => void,
  ): void;
  override query(...args: unknown[]): unknown {
    const [queryTextOrConfig, valuesOrCallback, callback] = args;
    const respond =
      typeof valuesOrCallback === 'function' ? valuesOrCallback : callback;
    const result = this.queryMock(queryTextOrConfig);
    if (typeof respond === 'function') {
      void result.then(
        (value) => {
          Reflect.apply(respond, undefined, [null, value]);
          return undefined;
        },
        (error: unknown) => {
          Reflect.apply(respond, undefined, [error]);
          return undefined;
        },
      );
      return undefined;
    }
    return result;
  }

  override getTransactionStatus(): TransactionStatus {
    return this.transactionStatus;
  }

  override end(callback?: (err: Error) => void): Promise<void> {
    this.ended = true;
    this.registry.removed.push(this);
    this.socket.destroy();
    if (callback !== undefined) Reflect.apply(callback, undefined, []);
    return Promise.resolve();
  }
}

function createSyntheticTransport(): SyntheticTransport {
  const registry: SyntheticRegistry = {
    clients: [],
    removed: [],
    succeedMode: false,
  };
  // pg-pool constructs Client with only its PoolConfig; bind this transport's
  // registry through a factory subclass so instances stay per-transport.
  class BoundSyntheticClient extends SyntheticClientImpl {
    constructor(config: PoolConfig = {}) {
      super(config, registry);
    }
  }
  return {
    clients: registry.clients,
    removed: registry.removed,
    Client: BoundSyntheticClient,
    succeedAll(): void {
      registry.succeedMode = true;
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

/** Narrows a settled checkout outcome to its borrowed client. */
function clientOf(outcome: { current: unknown }): PoolClient {
  const current = outcome.current;
  if (
    current instanceof SyntheticClientImpl &&
    typeof current.release === 'function'
  ) {
    return current;
  }
  throw new Error('checkout did not resolve to a client');
}

/** Holds the UTC verification query pending until the test completes it. */
function holdVerification(client: SyntheticClientImpl): {
  complete: () => void;
} {
  client.holdNextQuery();
  return {
    complete: () => client.completeQuery(),
  };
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

  /** Starts a first or retried attempt whose UTC verification stays pending. */
  async function startHeldVerification(
    transport: SyntheticTransport,
    pool: ReturnType<typeof makePool>,
    kind: 'first' | 'retry',
    connectAt: number,
  ): Promise<{
    client: SyntheticClientImpl;
    verification: { complete: () => void };
    callbackCount: () => number;
    callbackError: () => unknown;
  }> {
    let callbacks = 0;
    let error: unknown;
    pool.connect((callbackError) => {
      callbacks += 1;
      error = callbackError;
    });
    if (kind === 'retry') await failFirstThenRetry(transport);
    const client =
      kind === 'retry' ? transport.clients[1] : transport.clients[0];
    if (client === undefined) throw new Error('expected a synthetic client');
    const verification = holdVerification(client);
    clocks.jumpMono(connectAt);
    client.succeed();
    await flush();
    expect(client.queryMock).toHaveBeenCalledTimes(1);
    return {
      client,
      verification,
      callbackCount: () => callbacks,
      callbackError: () => error,
    };
  }

  /**
   * Proves a max:1 pool returned its slot exactly once after a refusal:
   * while the recovered client is held, a second checkout queues in the
   * wrapper (waitingCount 1). A double slot release would instead show
   * waitingCount 0 while pg-pool queues internally, masking the leak.
   */
  async function assertSlotReturnedExactlyOnce(
    pool: ReturnType<typeof makePool>,
    transport: SyntheticTransport,
  ): Promise<void> {
    transport.succeedAll();
    const recovered = outcomeOf(pool.connect());
    await flush();
    if (recovered.current === 'pending') {
      transport.clients.at(-1)?.succeed();
      await flush();
    }
    expect(recovered.current).not.toBe('pending');
    const second = outcomeOf(pool.connect());
    await flush();
    expect(pool.waitingCount).toBe(1);
    expect(second.current).toBe('pending');
    expect(pool.totalCount).toBe(1);
    expect(pool.idleCount).toBe(0);
    clientOf(recovered).release();
    await flush();
    // pg-pool pulses its internal queue on nextTick after an idle release.
    await jest.advanceTimersByTimeAsync(0);
    await flush();
    if (second.current === 'pending') {
      transport.clients.at(-1)?.succeed();
      await flush();
    }
    expect(second.current).not.toBe('pending');
    expect(pool.waitingCount).toBe(0);
    clientOf(second).release();
    expect(pool.idleCount).toBe(1);
    await pool.end();
  }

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
    reinstallClocks();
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
      reinstallClocks();
      const transport = createSyntheticTransport();
      const pool = makePool(transport);
      let callbacks = 0;
      let refusal: unknown;
      pool.connect((error) => {
        callbacks += 1;
        refusal = error;
      });

      await failFirstThenRetry(transport);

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
        await startHeldVerification(transport, pool, kind, connectAt);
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
        await startHeldVerification(transport, pool, kind, connectAt);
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
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    // Minimum cooldown (1,000 ms) and the shortest retry draws.
    jest.spyOn(Math, 'random').mockReturnValue(0);
    jest.useFakeTimers();
    clocks = new ControlledClocks().install();
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  function makePool(transport: SyntheticTransport, max: number) {
    return createPostgresPool('integration-test', {
      max,
      Client: transport.Client,
      connectionTimeoutMillis: POSTGRES_CONNECT_TIMEOUT_MS,
    });
  }

  const TRANSITIONS =
    'aihub_postgres_pool_breaker_transitions_total{pool="integration-test",state=';
  const SHED = 'aihub_postgres_pool_shed_total{pool="integration-test"} ';
  const transition = (state: string): string => `${TRANSITIONS}"${state}"} `;

  async function metric(prefix: string): Promise<number> {
    const line = await metricLine(prefix);
    return line === undefined ? 0 : Number(line.split(' ').at(-1));
  }

  const nonRetryable = (): Error =>
    Object.assign(new Error('password authentication failed'), {
      code: '28P01',
    });

  /**
   * The original reproduction: six slots held, five queued checkouts expiring
   * at 250 ms open the breaker. All six holders were admitted before that
   * open, so their later outcomes are stale for breaker purposes.
   */
  async function holdAllSlotsAndOpen() {
    const transport = createSyntheticTransport();
    const pool = makePool(transport, 6);
    const holders = Array.from({ length: 6 }, () => outcomeOf(pool.connect()));
    const waiters = Array.from({ length: 5 }, () => outcomeOf(pool.connect()));
    expect(pool.waitingCount).toBe(5);

    clocks.jumpMono(POSTGRES_ACQUISITION_TIMEOUT_MS);
    await advance(POSTGRES_ACQUISITION_TIMEOUT_MS);

    for (const waiter of waiters) {
      expect(waiter.current).toMatchObject({ code: 'P2024' });
    }
    // No handshake was started for a waiter that never got a slot.
    expect(transport.clients).toHaveLength(6);
    return { transport, pool, holders };
  }

  /**
   * Completes pending holders and returns their connections to the pool. With
   * `destroy`, the connection is left in a transaction so release destroys it
   * and the next borrower needs a fresh handshake the test can control.
   */
  async function settleHolders(
    transport: SyntheticTransport,
    holders: { current: unknown }[],
    { from = 0, to = holders.length, destroy = false } = {},
  ): Promise<void> {
    for (let index = from; index < to; index += 1) {
      const outcome = holders[index];
      if (outcome === undefined || outcome.current !== 'pending') continue;
      const client = transport.clients[index];
      if (destroy && client !== undefined) client.transactionStatus = 'T';
      client?.succeed();
      await flush();
      clientOf(outcome).release();
    }
    await flush();
  }

  async function startProbeCallback() {
    const { transport, pool, holders } = await holdAllSlotsAndOpen();
    await settleHolders(transport, holders, { destroy: true });
    const cooldown = POSTGRES_ACQUISITION_TIMEOUT_MS + BREAKER_COOLDOWN_MS;
    clocks.jumpMono(cooldown);
    const callback = jest.fn<void, [Error | undefined]>();
    pool.connect(callback);
    await flush();
    const attempt = transport.clients.at(-1);
    if (attempt === undefined) throw new Error('expected a probe attempt');
    return { transport, pool, cooldown, attempt, callback };
  }

  it('keeps the breaker open when a pre-open checkout succeeds at 300 ms and sheds until 1,250 ms', async () => {
    const opensBefore = await metric(transition('open'));
    const closesBefore = await metric(transition('closed'));
    const shedBefore = await metric(SHED);
    const { transport, pool, holders } = await holdAllSlotsAndOpen();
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
    const { transport, pool, holders } = await holdAllSlotsAndOpen();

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
    const { transport, pool, holders } = await holdAllSlotsAndOpen();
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
    const { transport, pool, holders } = await holdAllSlotsAndOpen();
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
      const { transport, pool, holders } = await holdAllSlotsAndOpen();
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
      await startProbeCallback();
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

  it('does not close the breaker when probe UTC verification completes after expiry', async () => {
    const opensBefore = await metric(transition('open'));
    const closesBefore = await metric(transition('closed'));
    const { transport, pool, cooldown, attempt, callback } =
      await startProbeCallback();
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
    const { transport, pool, holders } = await holdAllSlotsAndOpen();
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
    const { transport, pool, holders } = await holdAllSlotsAndOpen();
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
    const { transport, pool, holders } = await holdAllSlotsAndOpen();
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
