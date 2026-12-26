import { Logger } from '@nestjs/common';
import pgDefault from 'pg';

import type { EmailDeliveryDispatchState } from '@/modules/auth/email-delivery/application/ports/email-delivery-request.types';
import type { EmailDispatchWalReadPort } from '@/modules/auth/email-delivery/application/ports/email-dispatch-store.port';
import { EMAIL_DELIVERY_WAL_MESSAGE_PREFIX } from '@/modules/auth/email-delivery/infrastructure/outbox-store/email-delivery-wal.constants';
import { EmailOutboxWalConsumer } from '@/modules/auth/email-delivery/infrastructure/outbox-store/wal/email-outbox-wal.consumer';
import type { EmailOutboxPollerScheduler } from '@/modules/auth/email-delivery/infrastructure/poller-scheduler/email-outbox-poller.scheduler';

export type WalRowStatus = 'queued' | 'provider_accepted';

export interface WalRow {
  kind: string;
  status: WalRowStatus;
  attempts: number;
  lastAttemptAt: Date | null;
}

type Handler = (...args: unknown[]) => unknown;

const CONFIRMED_LSN = '0/0000000A';

/** Captures the last WAL byte the consumer acknowledged, from the real buffer. */
function readAcknowledgedLsn(buffer: Buffer): string {
  const upper = buffer.readUInt32BE(1).toString(16).toUpperCase();
  const lower = buffer.readUInt32BE(5).toString(16).toUpperCase();
  return `${upper}/${lower}`;
}

function writeLsn(buffer: Buffer, offset: number, lsn: string): void {
  const [upper = '0', lower = '0'] = lsn.split('/');
  buffer.writeUInt32BE(parseInt(upper, 16), offset);
  buffer.writeUInt32BE(parseInt(lower, 16), offset + 4);
}

const BEGIN_MESSAGE = Buffer.concat([
  Buffer.from([0x42]),
  Buffer.alloc(8),
  Buffer.alloc(8),
  Buffer.alloc(4),
]);

function beginMessage(commitLsn: string): Buffer {
  const message = Buffer.from(BEGIN_MESSAGE);
  writeLsn(message, 1, commitLsn);
  return message;
}

function requestMessage(id: string): Buffer {
  const prefix = Buffer.from(EMAIL_DELIVERY_WAL_MESSAGE_PREFIX + '\0', 'utf8');
  const content = Buffer.from(id, 'utf8');
  const header = Buffer.alloc(1 + 1 + 8);
  header.writeUInt8(0x4d, 0);
  header.writeUInt8(0b1, 1);
  const length = Buffer.alloc(4);
  length.writeInt32BE(content.length, 0);
  return Buffer.concat([header, prefix, length, content]);
}

function commitMessage(commitLsn: string, endLsn: string): Buffer {
  const message = Buffer.alloc(1 + 1 + 8 + 8 + 8);
  message.writeUInt8(0x43, 0);
  writeLsn(message, 2, commitLsn);
  writeLsn(message, 10, endLsn);
  return message;
}

function xlogData(payload: Buffer, lsn: string): Buffer {
  const chunk = Buffer.alloc(25 + payload.length);
  chunk.writeUInt8(0x77, 0);
  writeLsn(chunk, 1, lsn);
  writeLsn(chunk, 9, lsn);
  payload.copy(chunk, 25);
  return chunk;
}

class FakeConnection {
  readonly acks: string[] = [];
  readonly stream = { pause: () => undefined, resume: () => undefined };
  private readonly handlers = new Map<string, Handler[]>();

  on(event: string, handler: Handler): this {
    const list = this.handlers.get(event) ?? [];
    list.push(handler);
    this.handlers.set(event, list);
    return this;
  }

  once(event: string, handler: Handler): this {
    const wrapper = (...args: unknown[]): void => {
      this.off(event, wrapper);
      handler(...args);
    };
    const list = this.handlers.get(event) ?? [];
    list.push(wrapper);
    this.handlers.set(event, list);
    return this;
  }

  removeAllListeners(): void {
    this.handlers.clear();
  }

  emit(event: string, ...args: unknown[]): void {
    for (const handler of (this.handlers.get(event) ?? []).slice()) {
      handler(...args);
    }
  }

  sendCopyFromChunk(buffer: Buffer): void {
    const lsn = readAcknowledgedLsn(buffer);
    const harness = FakeReplicationClient.harness;
    if (harness !== undefined && harness.ackThrows > 0) {
      harness.ackThrows -= 1;
      throw new Error('standby status write failed');
    }
    this.acks.push(lsn);
    if (harness !== undefined) {
      harness.confirmedLsn = lsn;
    }
  }

  private off(event: string, handler: Handler): void {
    const list = this.handlers.get(event);
    if (list === undefined) return;
    this.handlers.set(
      event,
      list.filter((candidate) => candidate !== handler),
    );
  }
}

/**
 * Stands in for the wire under the real pg-logical-replication service. The
 * library still parses pgoutput, serializes acknowledgements, and catches a
 * rejected asynchronous listener exactly as it does in production.
 */
class FakeReplicationClient {
  static instances: FakeReplicationClient[] = [];
  static harness: WalHarness | undefined;

  readonly connection = new FakeConnection();
  readonly connectionTimeoutMillis: number | undefined;
  started = false;
  connectCalls = 0;
  ended = false;
  private readonly errorHandlers: Array<(error: Error) => void> = [];
  private subscription:
    | { resolve: () => void; reject: (error: Error) => void }
    | undefined;
  private connectTimer: NodeJS.Timeout | undefined;
  private connectReject: ((error: Error) => void) | undefined;
  private readonly pendingSetupQueries = new Map<
    (error: Error) => void,
    NodeJS.Timeout | undefined
  >();

  constructor(config: { connectionTimeoutMillis?: number }) {
    this.connectionTimeoutMillis = config.connectionTimeoutMillis;
    FakeReplicationClient.instances.push(this);
  }

  async connect(): Promise<void> {
    this.connectCalls += 1;
    const harness = FakeReplicationClient.harness;
    if (harness === undefined || harness.hangingAuthenticationAttempts === 0) {
      return;
    }
    harness.hangingAuthenticationAttempts -= 1;
    return new Promise<void>((_resolve, reject) => {
      this.connectReject = reject;
      if (this.connectionTimeoutMillis === undefined) return;
      this.connectTimer = setTimeout(() => {
        this.connectTimer = undefined;
        this.connectReject = undefined;
        reject(new Error('timeout expired'));
      }, this.connectionTimeoutMillis);
    });
  }

  on(_event: string, handler: (error: Error) => void): void {
    this.errorHandlers.push(handler);
  }

  // pg-logical-replication 2.7 detaches its setup error listener once the
  // connection is ready, before attaching the long-lived one.
  off(_event: string, handler: (error: Error) => void): void {
    const index = this.errorHandlers.indexOf(handler);
    if (index !== -1) this.errorHandlers.splice(index, 1);
  }

  removeAllListeners(): void {
    this.errorHandlers.length = 0;
  }

  async end(): Promise<void> {
    if (this.ended) return;
    this.ended = true;
    if (this.connectTimer !== undefined) clearTimeout(this.connectTimer);
    this.connectTimer = undefined;
    this.connectReject?.(new Error('Connection terminated unexpectedly'));
    this.connectReject = undefined;
    for (const [reject, timer] of this.pendingSetupQueries) {
      if (timer !== undefined) clearTimeout(timer);
      reject(new Error('Connection terminated unexpectedly'));
    }
    this.pendingSetupQueries.clear();
    this.subscription?.resolve();
  }

  /** Ends the connection the way a terminated server socket does. */
  terminate(): void {
    const error = new Error('Connection terminated unexpectedly');
    for (const handler of this.errorHandlers) handler(error);
    this.subscription?.reject(error);
  }

  query(
    query: string | { text: string; query_timeout?: number },
  ): Promise<unknown> {
    const sql = typeof query === 'string' ? query : query.text;
    if (!sql.startsWith('START_REPLICATION')) {
      const harness = FakeReplicationClient.harness;
      if (harness === undefined) {
        return Promise.reject(new Error('no replication harness'));
      }
      harness.senderTimeoutReads += 1;
      const queryTimeout =
        typeof query === 'string' ? undefined : query.query_timeout;
      harness.senderTimeoutQueryTimeouts.push(queryTimeout);
      if (harness.hangingSenderTimeoutQueryAttempts > 0) {
        harness.hangingSenderTimeoutQueryAttempts -= 1;
        return new Promise((_resolve, reject) => {
          let timer: NodeJS.Timeout | undefined;
          const fail = (error: Error): void => {
            if (timer !== undefined) clearTimeout(timer);
            this.pendingSetupQueries.delete(fail);
            reject(error);
          };
          this.pendingSetupQueries.set(fail, timer);
          if (queryTimeout !== undefined && queryTimeout > 0) {
            timer = setTimeout(
              () => fail(new Error('Query read timeout')),
              queryTimeout,
            );
            this.pendingSetupQueries.set(fail, timer);
          }
        });
      }
      if (harness.senderTimeoutError !== undefined) {
        return Promise.reject(harness.senderTimeoutError);
      }
      return Promise.resolve({
        rows: [{ setting: String(harness.senderTimeoutMs) }],
      });
    }
    const harness = FakeReplicationClient.harness;
    const subscriptionError = harness?.subscriptionErrors.shift();
    if (subscriptionError !== undefined)
      return Promise.reject(subscriptionError);
    return new Promise<void>((resolve, reject) => {
      this.subscription = { resolve, reject };
      this.started = true;
      this.connection.emit('replicationStart');
    });
  }

  deliver(lsn: string, endLsn: string, ids: readonly string[]): void {
    this.connection.emit('copyData', {
      chunk: xlogData(beginMessage(lsn), lsn),
    });
    for (const id of ids) {
      this.connection.emit('copyData', {
        chunk: xlogData(requestMessage(id), lsn),
      });
    }
    this.connection.emit('copyData', {
      chunk: xlogData(commitMessage(lsn, endLsn), endLsn),
    });
  }

  heartbeat(lsn: string): void {
    const chunk = Buffer.alloc(18);
    chunk.writeUInt8(0x6b, 0);
    writeLsn(chunk, 1, lsn);
    chunk.writeUInt8(0b1, 17);
    this.connection.emit('copyData', { chunk });
  }
}

export class WalHarness {
  readonly rows = new Map<string, WalRow>();
  readonly handoffs: string[] = [];
  readonly queuedIdsCalls: Array<{
    at: number;
    kinds: readonly string[];
    limit: number;
    exclude: number;
  }> = [];
  confirmedLsnReads = 0;
  confirmedLsnError: Error | undefined;
  senderTimeoutReads = 0;
  kindsReads = 0;
  private readonly retryable = new Set<string>();
  private queuedIdsFailures = 0;
  private queuedIdsFailureKinds: string | undefined;
  private queuedIdsGate: Promise<void> | undefined;
  private confirmedLsnGate: Promise<void> | undefined;
  private kindsGate: Promise<void> | undefined;
  private rejectKinds = false;
  readonly store: EmailDispatchWalReadPort;
  readonly scheduler: EmailOutboxPollerScheduler;
  consumer: EmailOutboxWalConsumer | undefined;
  held = false;
  readonly heldKinds = new Set<string>();
  confirmedLsn: string | null = CONFIRMED_LSN;
  senderTimeoutMs = 60_000;
  senderTimeoutError: Error | undefined;
  hangingAuthenticationAttempts = 0;
  hangingSenderTimeoutQueryAttempts = 0;
  readonly senderTimeoutQueryTimeouts: Array<number | undefined> = [];
  readonly subscriptionErrors: Error[] = [];
  /** How many upcoming standby status writes throw instead of sending. */
  ackThrows = 0;

  constructor() {
    FakeReplicationClient.instances = [];
    FakeReplicationClient.harness = this;
    this.store = {
      queuedIds: async (input) => {
        this.queuedIdsCalls.push({
          at: Date.now(),
          kinds: input.kinds,
          limit: input.limit,
          exclude: input.excludeIds.length,
        });
        if (this.queuedIdsGate !== undefined) {
          const gate = this.queuedIdsGate;
          this.queuedIdsGate = undefined;
          await gate;
        }
        if (
          this.queuedIdsFailures > 0 &&
          (this.queuedIdsFailureKinds === undefined ||
            input.kinds[0] === this.queuedIdsFailureKinds)
        ) {
          this.queuedIdsFailures -= 1;
          throw Object.assign(new Error('read dependency unavailable'), {
            code: '08006',
          });
        }
        return [...this.rows.entries()]
          .filter(
            ([id, row]) =>
              row.status === 'queued' &&
              input.kinds.some((kind) => kind === row.kind) &&
              !input.excludeIds.includes(id),
          )
          .slice(0, input.limit)
          .map(([id]) => id);
      },
      readKinds: async (ids) => this.readKinds(ids),
      readDispatchStates: async (ids) => {
        const states = new Map<string, EmailDeliveryDispatchState>();
        for (const id of ids) {
          const row = this.rows.get(id);
          if (row === undefined) continue;
          states.set(id, {
            status: row.status,
            attempts: row.attempts,
            lastAttemptAt: row.lastAttemptAt,
            leaseExpiresAt: null,
          });
        }
        return states;
      },
      readDispatchState: async (id) => {
        const row = this.rows.get(id);
        if (row === undefined) return null;
        return {
          status: row.status,
          attempts: row.attempts,
          lastAttemptAt: row.lastAttemptAt,
          leaseExpiresAt: null,
        };
      },
    };
    this.scheduler = {
      dispatchRequests: async (ids: readonly string[]) => this.dispatch(ids),
    } as unknown as EmailOutboxPollerScheduler;
  }

  get clients(): readonly FakeReplicationClient[] {
    return FakeReplicationClient.instances;
  }

  get client(): FakeReplicationClient {
    const client = FakeReplicationClient.instances.at(-1);
    if (client === undefined) throw new Error('no replication client');
    return client;
  }

  async start(): Promise<void> {
    this.begin();
    await pumpUntil(() => this.clients.length === 1 && this.client.started);
  }

  begin(): void {
    this.consumer = new EmailOutboxWalConsumer({
      applicationScope: 'production',
      replicationUrl: 'postgres://unused',
      store: this.store,
      scheduler: this.scheduler,
      slotName: 'unused',
      readConfirmedLsn: async () => {
        this.confirmedLsnReads += 1;
        if (this.confirmedLsnGate !== undefined) {
          const gate = this.confirmedLsnGate;
          this.confirmedLsnGate = undefined;
          await gate;
        }
        if (this.confirmedLsnError !== undefined) {
          const error = this.confirmedLsnError;
          this.confirmedLsnError = undefined;
          throw error;
        }
        return this.confirmedLsn;
      },
    });
    this.consumer.onModuleInit();
  }

  async stop(): Promise<void> {
    await this.consumer?.onApplicationShutdown();
    this.consumer = undefined;
  }

  failQueuedIds(count: number, kindsFirst?: string): void {
    this.queuedIdsFailures = count;
    this.queuedIdsFailureKinds = kindsFirst;
  }

  holdQueuedIds(gate: Promise<void>): void {
    this.queuedIdsGate = gate;
  }

  holdConfirmedLsn(gate: Promise<void>): void {
    this.confirmedLsnGate = gate;
  }

  holdKinds(gate: Promise<void>, reject = true): void {
    this.kindsGate = gate;
    this.rejectKinds = reject;
  }

  retryLater(id: string): void {
    this.retryable.add(id);
  }

  settle(id: string): void {
    this.retryable.delete(id);
  }

  insert(id: string, kind: string, attempts = 1): void {
    this.rows.set(id, {
      kind,
      status: 'queued',
      attempts,
      lastAttemptAt: new Date(),
    });
  }

  deliver(
    lsn: string,
    endLsn: string,
    requests: readonly { id: string; kind: string }[],
  ): void {
    for (const request of requests) this.insert(request.id, request.kind);
    this.client.deliver(
      lsn,
      endLsn,
      requests.map(({ id }) => id),
    );
  }

  private dispatch(ids: readonly string[]): readonly string[] {
    if (this.held) return [];
    const claimed: string[] = [];
    for (const id of ids) {
      const row = this.rows.get(id);
      if (row?.status !== 'queued') continue;
      if (this.heldKinds.has(row.kind)) continue;
      claimed.push(id);
      row.attempts += 1;
      row.lastAttemptAt = new Date();
      if (this.retryable.has(id)) continue;
      row.status = 'provider_accepted';
      this.handoffs.push(id);
    }
    return claimed;
  }

  private async readKinds(
    ids: readonly string[],
  ): Promise<ReadonlyMap<string, string>> {
    this.kindsReads += 1;
    if (this.kindsGate !== undefined) {
      const gate = this.kindsGate;
      this.kindsGate = undefined;
      await gate;
      if (this.rejectKinds) {
        this.rejectKinds = false;
        throw Object.assign(new Error('kind read unavailable'), {
          code: '08006',
        });
      }
    }
    return new Map(
      ids
        .filter((id) => this.rows.has(id))
        .map((id) => [id, this.rows.get(id)?.kind ?? '']),
    );
  }
}

export async function pump(turns = 2_000): Promise<void> {
  for (let turn = 0; turn < turns; turn += 1) await Promise.resolve();
}

/** Structured logger calls carrying one event name. */
export function events(
  spy: { mock: { calls: unknown[][] } },
  name: string,
): unknown[][] {
  return spy.mock.calls.filter(
    ([entry]) =>
      typeof entry === 'object' &&
      entry !== null &&
      (entry as { event?: unknown }).event === name,
  );
}

/** Standby positions in send order, with repeated keepalive positions collapsed. */
export function coalescedAcks(acks: readonly string[]): string[] {
  return acks.filter((lsn, index) => index === 0 || lsn !== acks[index - 1]);
}

export async function pumpUntil(
  predicate: () => boolean,
  turns = 5_000,
): Promise<void> {
  for (let turn = 0; turn < turns; turn += 1) {
    if (predicate()) return;
    await Promise.resolve();
  }
  if (!predicate()) throw new Error('condition did not settle');
}

export function deferred(): {
  readonly promise: Promise<void>;
  resolve: () => void;
  reject: (error: unknown) => void;
} {
  let release: (() => void) | undefined;
  let fail: ((error: unknown) => void) | undefined;
  const promise = new Promise<void>((resolve, reject) => {
    release = resolve;
    fail = reject;
  });
  return {
    promise,
    resolve: () => release?.(),
    reject: (error) => fail?.(error),
  };
}

/** Installs the transport under the real replication service. */
export function installFakeReplicationTransport(): () => void {
  const pgLike = pgDefault as unknown as { Client: unknown };
  const original = pgLike.Client;
  pgLike.Client = FakeReplicationClient;
  return () => {
    pgLike.Client = original;
  };
}

export const ROUTINE = 'organization_invite_email';
export const NOTICE = 'password_changed_notification';
export const RESET = 'password_reset_email';

export function requestIds(count: number, offset = 0): string[] {
  return Array.from(
    { length: count },
    (_, index) => `edr_${(index + offset).toString().padStart(26, '0')}`,
  );
}

export type LoggerSpy = { mock: { calls: unknown[][] } } & {
  mockRestore: () => void;
};

export class WalAdmissionTestContext {
  errors!: LoggerSpy;
  logs!: LoggerSpy;
  private activeHarness!: WalHarness;
  private restoreTransportFn: (() => void) | undefined;

  installTransport(): void {
    this.restoreTransportFn = installFakeReplicationTransport();
  }

  restoreTransport(): void {
    this.restoreTransportFn?.();
  }

  setup(): { harness: WalHarness; errors: LoggerSpy; logs: LoggerSpy } {
    jest.useFakeTimers();
    this.errors = jest.spyOn(Logger.prototype, 'error');
    this.logs = jest.spyOn(Logger.prototype, 'log');
    this.activeHarness = new WalHarness();
    return {
      harness: this.activeHarness,
      errors: this.errors,
      logs: this.logs,
    };
  }

  async teardown(): Promise<void> {
    await this.activeHarness.stop().catch(() => undefined);
    jest.useRealTimers();
    this.errors.mockRestore();
    this.logs.mockRestore();
  }

  async drainStartupBacklog(
    failures = 1,
    failureKind?: string,
  ): Promise<readonly string[]> {
    const ids = requestIds(451);
    for (const id of ids) this.activeHarness.insert(id, ROUTINE, 0);
    await this.activeHarness.start();
    await pumpUntil(() => this.activeHarness.queuedIdsCalls.length === 7);
    this.activeHarness.failQueuedIds(failures, failureKind);
    await jest.advanceTimersByTimeAsync(100);
    await pump();
    return ids;
  }

  async holdCompletionRecoveryRead(): Promise<ReturnType<typeof deferred>> {
    await this.drainStartupBacklog();
    const gate = deferred();
    this.activeHarness.holdQueuedIds(gate.promise);
    await jest.advanceTimersByTimeAsync(5_000);
    await pump();
    return gate;
  }
}

export interface WalAdmissionRefs {
  readonly ctx: WalAdmissionTestContext;
  readonly harness: WalHarness;
  readonly errors: LoggerSpy;
  readonly logs: LoggerSpy;
}

export function registerWalAdmissionLifecycle(): WalAdmissionRefs {
  const ctx = new WalAdmissionTestContext();
  let harness: WalHarness;
  let errors: LoggerSpy;
  let logs: LoggerSpy;

  beforeAll(() => ctx.installTransport());

  afterAll(() => ctx.restoreTransport());

  beforeEach(() => {
    ({ harness, errors, logs } = ctx.setup());
  });

  afterEach(() => ctx.teardown());

  return {
    ctx,
    get harness() {
      return harness;
    },
    get errors() {
      return errors;
    },
    get logs() {
      return logs;
    },
  };
}
