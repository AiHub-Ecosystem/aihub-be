import { type ChildProcess, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

import type { Pool } from 'pg';
import { ulid } from 'ulid';

import { createCliRuntimeSecretProvider } from '@/cli/clients/runtime/runtime-secret-provider';
import { EmailDeliveryPoller } from '@/modules/auth/email-delivery/application/poller/email-delivery-poller';
import type { EmailProviderOutageCircuitPort } from '@/modules/auth/email-delivery/application/ports/email-provider-outage-circuit.port';
import type { EmailSendRateLimiterPort } from '@/modules/auth/email-delivery/application/ports/email-send-rate-limiter.port';
import { PostgresEmailDispatchStore } from '@/modules/auth/email-delivery/infrastructure/outbox-store/postgres/postgres-email-dispatch-store';
import { EmailOutboxWalConsumer } from '@/modules/auth/email-delivery/infrastructure/outbox-store/wal/email-outbox-wal.consumer';
import { createEmailPayloadCipher } from '@/modules/auth/email-delivery/infrastructure/payload-cipher/email-payload-cipher';
import { EmailOutboxPollerScheduler } from '@/modules/auth/email-delivery/infrastructure/poller-scheduler/email-outbox-poller.scheduler';
import { PostgresEmailCredentialRepository } from '@/modules/auth/email-delivery/infrastructure/postgres/postgres-email-credential.repository';
import { PostgresEmailDailySendBudget } from '@/modules/auth/email-delivery/infrastructure/postgres/postgres-email-daily-send-budget';
import {
  EMAIL_SEND_RATE_RESERVATION_KEY,
  RedisEmailSendRateLimiter,
} from '@/modules/auth/email-delivery/infrastructure/redis-rate-limiter/redis-email-send-rate-limiter';
import { ResendEmailSender } from '@/modules/auth/email-delivery/infrastructure/resend/resend-email.sender';
import { findInvitationCredential } from '@/modules/identity/invitations/infrastructure/postgres-invitation-credentials';
import {
  createSandboxTestRedis,
  createTestPool,
  resetIdentityTables,
  sandboxTestRedisUrl,
  testDatabaseUrl,
} from '../../../shared/database';
import { waitFor } from '../../../shared/wait-for';
import {
  type PostgresAuthClient,
  createPostgresAuthClient,
} from '../../postgres-auth.client';
import { allowProviderOutagePermit } from '../email-dispatch-permits';

export const AT = new Date('2026-12-07T12:00:00.000Z');
export const PREVIOUS_AT = new Date(AT.getTime() - 360_000);
export const RETRY_AT = new Date(AT.getTime() + 120_000);
/** Default-batch lease horizon (#1348): attempt + overhead per request, plus margin. */
export const DEFAULT_BATCH_LEASE_MS = EmailDeliveryPoller.leaseMsFor(10);
export const LEASE_END = new Date(AT.getTime() + DEFAULT_BATCH_LEASE_MS);
// #1348 timing contract (ADR-0241), shared by every scenario below.
export const RENEWAL_FLOOR_MS = 20_000;
export const HANDOFF_MINIMUM_MS = 15_000;
export const INSUFFICIENT_DEFER_MS = 60_000;
// The capacity policy a refund must leave consumed: a generous per-minute
// cap so the reservation itself is never the reason a scenario defers.
export const CAPACITY_LIMIT_PER_MINUTE = 1_000;
export const CAPACITY_WINDOW_MS = 60_000;
export const secrets =
  createCliRuntimeSecretProvider().getSnapshot().emailOutbox;
export const cipher = createEmailPayloadCipher(secrets);

export type CrashBoundary =
  | 'release_failed'
  | 'commit_unacknowledged'
  | 'confirmed'
  | 'intent_committed'
  | 'response_received'
  | 'circuit_pending';
export type FixtureOutcome = 409 | 401 | 403 | 429 | 503 | 'transport';

export interface RefundRow {
  readonly status: string;
  readonly attempts: number;
  readonly last_attempt_at: Date | null;
  readonly lease_owner: string | null;
  readonly lease_expires_at: Date | null;
  readonly first_provider_handoff_at: Date | null;
  readonly last_error_code: string | null;
  readonly payload_present: boolean;
  readonly failure_reported_at: Date | null;
  readonly refund_intent: unknown;
}

export async function rowOf(pool: Pool, id: string): Promise<RefundRow> {
  const result = await pool.query<RefundRow>(
    `SELECT status, attempts, last_attempt_at, lease_owner, lease_expires_at,
      first_provider_handoff_at, last_error_code,
      payload_ciphertext IS NOT NULL AS payload_present, failure_reported_at,
      refund_intent
     FROM email_delivery_requests WHERE id = $1`,
    [id],
  );
  const row = result.rows[0];
  if (row === undefined) throw new Error('refund fixture row is missing');
  return row;
}

export async function seed(pool: Pool, attempts: number): Promise<string> {
  const id = `edr_${ulid()}`;
  await pool.query(
    `INSERT INTO email_delivery_requests
      (id, kind, status, attempts, last_attempt_at, created_at, payload_ciphertext)
     VALUES ($1, 'account_closure_confirmation_email', 'queued', $2, $3, $4, $5)`,
    [
      id,
      attempts,
      attempts === 0 ? null : PREVIOUS_AT,
      AT,
      cipher.encrypt(JSON.stringify({ email: 'closed@example.test' }), {
        id,
        kind: 'account_closure_confirmation_email',
      }),
    ],
  );
  return id;
}

export function leaseDatabase() {
  const pool = createTestPool();
  const client = createPostgresAuthClient(testDatabaseUrl());
  const store = PostgresEmailDispatchStore.withKeyring(client, secrets);
  return {
    pool,
    client,
    store,
    reset: async () => resetIdentityTables(pool),
    close: async () => {
      await client.close();
      await pool.end();
    },
  };
}

export interface HeldRow {
  readonly id: string;
  readonly holderPid: number;
  /** Writes the replacement claim inside the holding transaction. */
  takeover(owner: string, leaseExpiresAt: Date): Promise<void>;
  release(): Promise<void>;
}

/**
 * Holds one delivered row under a real PostgreSQL row lock from a dedicated
 * connection, so a test can prove which transaction committed first without
 * sleeping (#2352). The fence under proof is the row's `lease_owner`.
 */
export async function holdRow(pool: Pool, id: string): Promise<HeldRow> {
  const connection = await pool.connect();
  try {
    await connection.query('BEGIN');
    await connection.query(
      'SELECT id FROM email_delivery_requests WHERE id = $1 FOR UPDATE',
      [id],
    );
    const pid = (
      await connection.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')
    ).rows[0]?.pid;
    if (pid === undefined) throw new Error('row lock holder has no pid');
    let released = false;
    return {
      id,
      holderPid: pid,
      takeover: async (owner, leaseExpiresAt) => {
        await connection.query(
          'UPDATE email_delivery_requests SET lease_owner = $2, lease_expires_at = $3 WHERE id = $1',
          [id, owner, leaseExpiresAt],
        );
      },
      release: async () => {
        if (released) return;
        released = true;
        try {
          await connection.query('COMMIT');
        } finally {
          connection.release();
        }
      },
    };
  } catch (error) {
    await connection.query('ROLLBACK').then(
      () => connection.release(),
      () => connection.release(true),
    );
    throw error;
  }
}

export async function providerFixture(outcome: FixtureOutcome = 409): Promise<{
  readonly url: string;
  readonly calls: { key: string | undefined; outcome: FixtureOutcome | 202 }[];
  close(): Promise<void>;
}> {
  const calls: { key: string | undefined; outcome: FixtureOutcome | 202 }[] =
    [];
  const server = createServer((request, response) => {
    const result = calls.length === 0 ? outcome : 202;
    const header = request.headers['idempotency-key'];
    calls.push({
      key: typeof header === 'string' ? header : undefined,
      outcome: result,
    });
    request.resume();
    if (result === 'transport') {
      request.socket.destroy();
      return;
    }
    response.writeHead(result, {
      'content-type': 'application/json',
      'retry-after': '120',
    });
    response.end(
      JSON.stringify(
        result === 409
          ? { name: 'concurrent_idempotent_requests' }
          : { id: 'fixture-message' },
      ),
    );
  });
  server.listen(0, '127.0.0.1');
  const close = async (): Promise<void> =>
    new Promise<void>((resolve, reject) => {
      server.close((error) =>
        error === undefined ? resolve() : reject(error),
      );
      server.closeAllConnections();
    });
  try {
    await once(server, 'listening');
    const address = server.address();
    if (address === null || typeof address === 'string')
      throw new Error('fixture is not listening');
    return {
      url: `http://127.0.0.1:${address.port}`,
      calls,
      close,
    };
  } catch (error) {
    await close().catch(() => undefined);
    throw error;
  }
}

export function makePoller(input: {
  readonly client: PostgresAuthClient;
  readonly pool: Pool;
  readonly store: PostgresEmailDispatchStore;
  readonly url: string;
  readonly owner: string;
  readonly now: () => Date;
  readonly circuit?: EmailProviderOutageCircuitPort;
  readonly sendRateLimiter?: EmailSendRateLimiterPort;
  readonly batchSize?: number;
  readonly onTerminalFailure?: (failure: {
    readonly id: string;
    readonly errorCode: string;
  }) => void;
}): EmailDeliveryPoller {
  const sender = new ResendEmailSender(
    { apiKey: 'local-fixture-only' },
    'fixture@example.test',
    async (_url, init) => fetch(input.url, init),
  );
  return new EmailDeliveryPoller(
    input.store,
    new PostgresEmailCredentialRepository(
      input.client,
      findInvitationCredential,
    ),
    cipher,
    sender,
    input.sendRateLimiter ?? { reserve: async () => ({ reserved: true }) },
    input.circuit ?? allowProviderOutagePermit,
    input.now,
    { hash: (raw) => createHash('sha256').update(raw).digest('hex') },
    {
      owner: input.owner,
      ...(input.batchSize === undefined ? {} : { batchSize: input.batchSize }),
      dailySendBudget: new PostgresEmailDailySendBudget(() => input.pool, {
        dailyBudget: 80,
        invitationBudget: 64,
      }),
      ...(input.onTerminalFailure === undefined
        ? {}
        : { onTerminalFailure: input.onTerminalFailure }),
    },
  );
}

export function startWorker(
  id: string,
  url: string,
  boundary: CrashBoundary,
  extraEnv: Readonly<Record<string, string>> = {},
): ChildProcess {
  return spawn(
    process.execPath,
    [
      join(process.cwd(), 'node_modules/jest/bin/jest.js'),
      '--config',
      'jest.config.db-worker.cjs',
      '--runInBand',
      '--runTestsByPath',
      join(
        process.cwd(),
        'test/db/auth/email-delivery/refund/refund-process-kill.worker.spec.ts',
      ),
    ],
    {
      cwd: process.cwd(),
      env: {
        ...process.env,
        ...extraEnv,
        NODE_ENV: 'test',
        DATABASE_URL: testDatabaseUrl(),
        REFUND_REQUEST_ID: id,
        REFUND_FIXTURE_URL: url,
        REFUND_BOUNDARY: boundary,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
}

export async function waitForBarrier(
  worker: ChildProcess,
  boundary: CrashBoundary,
): Promise<void> {
  const stdout = worker.stdout;
  if (stdout === null || worker.stderr === null)
    throw new Error('worker has no output pipes');
  let diagnostics = '';
  worker.stderr.on('data', (chunk: Buffer) => {
    diagnostics = (diagnostics + chunk.toString()).slice(-4_096);
  });
  await new Promise<void>((resolve, reject) => {
    const lines = createInterface({ input: stdout });
    // real-timer-ok: bounds child Jest startup and stdout synchronization; the worker test itself is capped at 60 s.
    const timer = setTimeout(
      () =>
        finish(new Error(`worker did not reach ${boundary}: ${diagnostics}`)),
      75_000,
    );
    const exited = () =>
      finish(new Error(`worker exited before ${boundary}: ${diagnostics}`));
    const failed = (error: Error) => finish(error);
    function finish(error?: Error): void {
      clearTimeout(timer);
      lines.close();
      worker.off('exit', exited);
      worker.off('error', failed);
      if (error === undefined) resolve();
      else reject(error);
    }
    worker.once('exit', exited);
    worker.once('error', failed);
    lines.on('line', (line: string) => {
      if (line === `REFUND_BARRIER:${boundary}`) finish();
    });
  });
}

export async function killWorker(worker: ChildProcess): Promise<void> {
  if (worker.exitCode !== null || worker.signalCode !== null) return;
  const exited = once(worker, 'exit');
  if (!worker.kill('SIGKILL'))
    throw new Error('could not terminate fixture child');
  await exited;
}

export interface DiscoveryHarness {
  readonly scheduler: EmailOutboxPollerScheduler;
  startConsumer(): EmailOutboxWalConsumer;
}

/**
 * The real consumer, scheduler and poller a scenario wires together. The
 * consumer owns startup discovery and WAL admission, so scenarios assert the
 * durable row, the provider stub's calls and the slot's confirmed flush
 * position instead of recording private calls.
 */
export function discoveryHarness(input: {
  readonly store: PostgresEmailDispatchStore;
  readonly poller: EmailDeliveryPoller;
  readonly slot: string;
}): DiscoveryHarness {
  const scheduler = new EmailOutboxPollerScheduler({
    poller: input.poller,
    enabled: false,
  });
  return {
    scheduler,
    startConsumer: () => {
      const consumer = new EmailOutboxWalConsumer({
        applicationScope: 'production',
        replicationUrl: testDatabaseUrl(),
        store: input.store,
        scheduler,
        slotName: input.slot,
        readConfirmedLsn: async () => input.store.readWalConfirmedLsn(),
      });
      consumer.onModuleInit();
      return consumer;
    },
  };
}

/**
 * Stops the running consumer, waits for its walsender to release the slot,
 * restarts it, and waits until the request settles terminally.
 */
export async function restartConsumerUntilTerminal(input: {
  readonly consumer: EmailOutboxWalConsumer | undefined;
  readonly harness: DiscoveryHarness;
  readonly held: HeldSlot;
  readonly pool: Pool;
  readonly id: string;
}): Promise<EmailOutboxWalConsumer> {
  await input.consumer?.onApplicationShutdown();
  if (!(await waitFor(async () => input.held.inactive(), 5_000))) {
    throw new Error('replication slot stayed active after consumer shutdown');
  }
  const restarted = input.harness.startConsumer();
  if (
    !(await waitFor(
      async () =>
        (await rowOf(input.pool, input.id)).status === 'provider_accepted',
      10_000,
    ))
  ) {
    throw new Error('request did not reach provider_accepted after restart');
  }
  return restarted;
}

/**
 * Runs every independent cleanup step even when an earlier one rejects, then
 * rethrows the first failure so it is not masked by a later one.
 */
export async function cleanupAll(
  steps: readonly (() => unknown)[],
): Promise<void> {
  let firstError: unknown;
  let failed = false;
  for (const step of steps) {
    try {
      await step();
    } catch (error) {
      if (!failed) firstError = error;
      failed = true;
    }
  }
  if (failed) throw firstError;
}

export interface ConfirmedRefund {
  readonly id: string;
  readonly row: RefundRow;
  readonly fixture: Awaited<ReturnType<typeof providerFixture>>;
}

export interface HeldSlot {
  readonly slot: string;
  inactive(): Promise<boolean>;
  drop(): Promise<void>;
}

/** Creates the delivery publication once per scenario; callers drop it. */
export async function createPublication(pool: Pool): Promise<void> {
  await pool.query('CREATE PUBLICATION aihub_email_delivery');
}

export async function dropPublication(pool: Pool): Promise<void> {
  await pool.query('DROP PUBLICATION aihub_email_delivery');
}

/** Waits for the walsender to release the slot, then drops it. */
export async function releaseSlot(held: HeldSlot | undefined): Promise<void> {
  if (held === undefined) return;
  if (!(await waitFor(async () => held.inactive(), 5_000))) {
    throw new Error(`Replication slot ${held.slot} stayed active after 5000ms`);
  }
  await held.drop();
}

export interface HeldPublicationSlot {
  readonly held: HeldSlot;
  release(): Promise<void>;
}

/**
 * Creates the publication and one slot as one setup: if slot creation
 * fails, the publication is dropped before the error propagates, so a
 * caller never leaks a publication it did not record.
 */
export async function heldPublicationSlot(
  pool: Pool,
  prefix: string,
): Promise<HeldPublicationSlot> {
  await createPublication(pool);
  try {
    const held = await heldSlot(pool, prefix);
    let released: Promise<void> | undefined;
    return {
      held,
      release: async () =>
        (released ??= cleanupAll([
          async () => releaseSlot(held),
          async () => dropPublication(pool),
        ])),
    };
  } catch (error) {
    await dropPublication(pool).catch(() => undefined);
    throw error;
  }
}

/** A logical replication slot for one scenario, dropped on cleanup. */
export async function heldSlot(pool: Pool, prefix: string): Promise<HeldSlot> {
  const slot = `${prefix}_${ulid().toLowerCase()}`;
  await pool.query('SELECT pg_create_logical_replication_slot($1, $2)', [
    slot,
    'pgoutput',
  ]);
  return {
    slot,
    inactive: async () => {
      const result = await pool.query<{ active: boolean }>(
        'SELECT active FROM pg_replication_slots WHERE slot_name = $1',
        [slot],
      );
      return result.rows[0]?.active !== true;
    },
    drop: async () => {
      await pool.query('SELECT pg_drop_replication_slot($1)', [slot]);
    },
  };
}

/**
 * Emits one WAL delivery message for a request in its own commit. The
 * commit's end LSN is the consumer's `commitEndLsn`, which SQL cannot read
 * back; scenarios therefore compare confirmed-flush positions captured
 * before and after the emit instead of claiming a commit end.
 */
export async function emitDelivery(pool: Pool, id: string): Promise<void> {
  await pool.query(
    `SELECT pg_logical_emit_message(true, 'aihub_email_delivery', $1)::text`,
    [id],
  );
}

/**
 * A poller whose sender records every idempotency key it is handed, for
 * scenarios that assert no duplicate handoff across replay or reconnect.
 */
export function recordingPoller(input: {
  readonly client: PostgresAuthClient;
  readonly store: PostgresEmailDispatchStore;
  readonly owner: string;
  readonly now: () => Date;
  readonly sent: string[];
  readonly responseBarrier?: Promise<void>;
  readonly batchSize?: number;
  readonly leaseMs?: number;
}): EmailDeliveryPoller {
  return new EmailDeliveryPoller(
    input.store,
    new PostgresEmailCredentialRepository(
      input.client,
      findInvitationCredential,
    ),
    cipher,
    {
      send: async (_message, options) => {
        if (options?.idempotencyKey !== undefined)
          input.sent.push(options.idempotencyKey);
        await input.responseBarrier;
        return { status: 202, retryAfter: undefined };
      },
    },
    { reserve: async () => ({ reserved: true as const }) },
    allowProviderOutagePermit,
    input.now,
    { hash: (raw) => createHash('sha256').update(raw).digest('hex') },
    {
      owner: input.owner,
      ...(input.batchSize === undefined ? {} : { batchSize: input.batchSize }),
      ...(input.leaseMs === undefined ? {} : { leaseMs: input.leaseMs }),
    },
  );
}

/**
 * Seeds one refundable request, runs the crash worker to its confirmed
 * refund barrier, and kills it, returning the committed row and the live
 * provider fixture (the caller closes it). Shared by the startup-recovery
 * scenarios so the crash boundary is stated once.
 */
export async function seedConfirmedRefund(
  pool: Pool,
  boundary: CrashBoundary = 'confirmed',
): Promise<ConfirmedRefund> {
  const id = await seed(pool, 2);
  const fixture = await providerFixture();
  let worker: ChildProcess | undefined;
  try {
    worker = startWorker(id, fixture.url, boundary, {
      REFUND_CAPACITY_LIMITER: '1',
    });
    await waitForBarrier(worker, boundary);
    await killWorker(worker);
    if (worker.signalCode !== 'SIGKILL')
      throw new Error(`expected SIGKILL, got ${String(worker.signalCode)}`);
    return { id, row: await rowOf(pool, id), fixture };
  } catch (error) {
    // Every cleanup runs, but the setup failure stays the one the caller sees.
    const child = worker;
    await cleanupAll([
      async () => fixture.close(),
      ...(child === undefined ? [] : [async () => killWorker(child)]),
    ]).catch(() => undefined);
    throw error;
  }
}

export interface CrashedRefundScenario {
  readonly id: string;
  readonly row: RefundRow;
  readonly fixture: Awaited<ReturnType<typeof providerFixture>>;
  readonly held: HeldSlot;
  release(): Promise<void>;
}

/**
 * Creates the publication and slot, then seeds one request and kills its
 * dispatch worker at the given crash boundary. The caller drops the
 * publication and slot and closes the fixture.
 */
export async function crashedRefundScenario(
  pool: Pool,
  slotPrefix: string,
  boundary: CrashBoundary,
): Promise<CrashedRefundScenario> {
  const setup = await heldPublicationSlot(pool, slotPrefix);
  try {
    const crashed = await seedConfirmedRefund(pool, boundary);
    return {
      id: crashed.id,
      row: crashed.row,
      fixture: crashed.fixture,
      held: setup.held,
      release: async () => setup.release(),
    };
  } catch (error) {
    // Cleanup must not replace the setup failure the caller needs.
    await setup.release().catch(() => undefined);
    throw error;
  }
}

export interface CapacityCharges {
  readonly limiter: RedisEmailSendRateLimiter;
  readonly redis: ReturnType<typeof createSandboxTestRedis>;
  rateSlot(): Promise<string | null>;
  dailyUsed(): Promise<number>;
  cleanup(): Promise<void>;
}

/** One limiter over the shared sandbox Redis, under the fixture policy. */
export function createCapacityLimiter(
  redis: ReturnType<typeof createSandboxTestRedis>,
): RedisEmailSendRateLimiter {
  return new RedisEmailSendRateLimiter(
    sandboxTestRedisUrl(),
    CAPACITY_LIMIT_PER_MINUTE,
    CAPACITY_WINDOW_MS,
    redis,
  );
}

// The sandbox client disables the offline queue: wait for readiness before
// the first command instead of racing the connection. A failed connection
// or a bounded wait rejects instead of hanging the lane forever.
const REDIS_READY_TIMEOUT_MS = 5_000;
export async function whenRedisReady(
  redis: ReturnType<typeof createSandboxTestRedis>,
): Promise<void> {
  if (redis.status === 'ready') return;
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error('sandbox Redis did not become ready in time'));
    }, REDIS_READY_TIMEOUT_MS);
    const onReady = (): void => {
      cleanup();
      resolve();
    };
    const onError = (error: Error): void => {
      cleanup();
      reject(error);
    };
    const cleanup = (): void => {
      clearTimeout(timer);
      redis.off('ready', onReady);
      redis.off('error', onError);
    };
    redis.once('ready', onReady);
    redis.once('error', onError);
  });
}

/**
 * The real isolated Redis rate limiter and PostgreSQL daily budget a
 * refund must leave consumed: a refund returns only the per-request
 * attempt, never these charges (#2343, #2352).
 */
export async function capacityCharges(pool: Pool): Promise<CapacityCharges> {
  const redis = createSandboxTestRedis();
  let limiter: RedisEmailSendRateLimiter | undefined;
  try {
    await whenRedisReady(redis);
    await redis.del(EMAIL_SEND_RATE_RESERVATION_KEY);
    limiter = createCapacityLimiter(redis);
    return {
      limiter,
      redis,
      rateSlot: async () => redis.get(EMAIL_SEND_RATE_RESERVATION_KEY),
      dailyUsed: async () => {
        const result = await pool.query<{ used: number }>(
          'SELECT reserved_sends::int AS used FROM email_daily_send_budgets WHERE id = 1',
        );
        return result.rows[0]?.used ?? 0;
      },
      cleanup: async () => {
        try {
          await redis.del(EMAIL_SEND_RATE_RESERVATION_KEY);
        } finally {
          // The caller owns the client, so it closes exactly once here; the
          // limiter only ever disconnects the client it created itself.
          redis.disconnect();
        }
      },
    };
  } catch (error) {
    redis.disconnect();
    throw error;
  }
}
