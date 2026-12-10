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
  createPostgresPool,
} from '@/common/postgres/postgres-pool';
import { BREAKER_COOLDOWN_MS } from '@/common/postgres/postgres-pool-backoff';

/** A socket PassThrough with the ref/unref surface pg's Connection calls. */
export class SyntheticSocket extends PassThrough {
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
export interface SyntheticTransport {
  readonly clients: SyntheticClientImpl[];
  readonly removed: SyntheticClientImpl[];
  readonly Client: new (config?: PoolConfig) => SyntheticClientImpl;
  succeedAll(): void;
}

export const refusedError = (): Error =>
  Object.assign(new Error('connect ECONNREFUSED'), {
    code: 'ECONNREFUSED',
  });

/** Registry a synthetic instance records itself in; bound at construction. */
interface SyntheticRegistry {
  clients: SyntheticClientImpl[];
  removed: SyntheticClientImpl[];
  succeedMode: boolean;
}

export type SyntheticResult = QueryResult<QueryResultRow>;
export const syntheticResult = (rows: QueryResultRow[]): SyntheticResult => ({
  rows,
  command: 'SELECT',
  rowCount: rows.length,
  oid: 0,
  fields: [],
});

export class SyntheticClientImpl extends Client {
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

export function createSyntheticTransport(): SyntheticTransport {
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
export class ControlledClocks {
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

export async function flush(turns = 20): Promise<void> {
  for (let turn = 0; turn < turns; turn += 1) await Promise.resolve();
}

/** Advances fake timers in 1 ms steps, flushing microtasks between steps. */
export async function advance(ms: number): Promise<void> {
  for (let elapsed = 0; elapsed < ms; elapsed += 1) {
    jest.advanceTimersByTime(1);
    await Promise.resolve();
  }
  await flush();
}

export function outcomeOf<T>(pending: Promise<T>): { current: unknown } {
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
export function clientOf(outcome: { current: unknown }): PoolClient {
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
export function holdVerification(client: SyntheticClientImpl): {
  complete: () => void;
} {
  client.holdNextQuery();
  return {
    complete: () => client.completeQuery(),
  };
}

export async function metricLine(prefix: string): Promise<string | undefined> {
  const payload = await getMetrics();
  return payload.split('\n').find((candidate) => candidate.startsWith(prefix));
}
export function installMonotonicClocks(randomValue: number): ControlledClocks {
  jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  jest.spyOn(Math, 'random').mockReturnValue(randomValue);
  jest.useFakeTimers();
  return new ControlledClocks().install();
}

export function reinstallMonotonicClocks(): ControlledClocks {
  jest.restoreAllMocks();
  jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  jest.spyOn(Math, 'random').mockReturnValue(0.999);
  return new ControlledClocks().install();
}

export function makePool(
  transport: SyntheticTransport,
  max = 1,
): ReturnType<typeof createPostgresPool> {
  return createPostgresPool('integration-test', {
    max,
    Client: transport.Client,
    connectionTimeoutMillis: POSTGRES_CONNECT_TIMEOUT_MS,
  });
}
/** Fails the first attempt at 80 ms; the deterministic retry starts at 110 ms. */
export async function failFirstThenRetry(
  transport: SyntheticTransport,
  clocks: ControlledClocks,
): Promise<void> {
  clocks.jumpMono(80);
  transport.clients[0]?.fail(refusedError());
  await flush();
  clocks.jumpMono(110);
  await advance(30);
  expect(transport.clients).toHaveLength(2);
}

/** Starts a first or retried attempt whose UTC verification stays pending. */
export async function startHeldVerification(
  transport: SyntheticTransport,
  clocks: ControlledClocks,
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
  if (kind === 'retry') await failFirstThenRetry(transport, clocks);
  const client = kind === 'retry' ? transport.clients[1] : transport.clients[0];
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
export async function assertSlotReturnedExactlyOnce(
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
export async function metric(prefix: string): Promise<number> {
  const line = await metricLine(prefix);
  return line === undefined ? 0 : Number(line.split(' ').at(-1));
}

export const TRANSITIONS =
  'aihub_postgres_pool_breaker_transitions_total{pool="integration-test",state=';
export const SHED = 'aihub_postgres_pool_shed_total{pool="integration-test"} ';
export const transition = (state: string): string =>
  `${TRANSITIONS}"${state}"} `;

export const nonRetryable = (): Error =>
  Object.assign(new Error('password authentication failed'), {
    code: '28P01',
  });
export async function holdAllSlotsAndOpen(clocks: ControlledClocks) {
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

export async function settleHolders(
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

export async function startProbeCallback(clocks: ControlledClocks) {
  const { transport, pool, holders } = await holdAllSlotsAndOpen(clocks);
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
