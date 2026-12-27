import { type ChildProcess, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { join } from 'node:path';

import { Logger } from '@nestjs/common';
import type { PoolClient } from 'pg';
import { ulid } from 'ulid';

import { createCliRuntimeSecretProvider } from '@/cli/clients/runtime/runtime-secret-provider';
import { getMetrics } from '@/common/observability/metrics/metrics';
import { EmailDeliveryPoller } from '@/modules/auth/email-delivery/application/poller/email-delivery-poller';
import type { EmailDeliveryKind } from '@/modules/auth/email-delivery/application/ports/email-delivery-request.port';
import type { EmailDispatchWalReadPort } from '@/modules/auth/email-delivery/application/ports/email-dispatch-store.port';
import type {
  EmailDispatchOptions,
  EmailMessage,
  EmailProviderResponse,
  EmailSenderPort,
} from '@/modules/auth/email-delivery/application/ports/email-sender.port';
import { recordEmailOutboxFirstHandoff } from '@/modules/auth/email-delivery/infrastructure/metrics/email-delivery-metrics';
import { EMAIL_DELIVERY_WAL_MESSAGE_PREFIX } from '@/modules/auth/email-delivery/infrastructure/outbox-store/email-delivery-wal.constants';
import { PostgresEmailDispatchStore } from '@/modules/auth/email-delivery/infrastructure/outbox-store/postgres/postgres-email-dispatch-store';
import { RECONNECT_DELAY_MS } from '@/modules/auth/email-delivery/infrastructure/outbox-store/wal/email-outbox-wal.admission';
import { EmailOutboxWalConsumer } from '@/modules/auth/email-delivery/infrastructure/outbox-store/wal/email-outbox-wal.consumer';
import { createEmailPayloadCipher } from '@/modules/auth/email-delivery/infrastructure/payload-cipher/email-payload-cipher';
import { EmailOutboxPollerScheduler } from '@/modules/auth/email-delivery/infrastructure/poller-scheduler/email-outbox-poller.scheduler';
import { PostgresEmailCredentialRepository } from '@/modules/auth/email-delivery/infrastructure/postgres/postgres-email-credential.repository';
import { PostgresEmailDeliveryRequestRepository } from '@/modules/auth/email-delivery/infrastructure/postgres/postgres-email-delivery-request.repository';
import { ARGON2ID_DUMMY_HASH } from '@/modules/auth/local-credentials/application/argon2id-parameters';
import type { AuthRateLimiterPort } from '@/modules/auth/rate-limit/application/auth-rate-limiter.port';
import { findInvitationCredential } from '@/modules/identity/invitations/infrastructure/postgres-invitation-credentials';
import {
  createTestPool,
  resetIdentityTables,
  testDatabaseUrl,
} from '../../../shared/database';
import { waitFor } from '../../../shared/wait-for';
import { createPostgresAuthClient } from '../../postgres-auth.client';
import {
  allowInvitationEmailRateLimit,
  allowProviderOutagePermit,
  allowSendRateReservation,
} from '../email-dispatch-permits';

const PUBLICATION = 'aihub_email_delivery';
const FUTURE_KIND = 'future_notice_kind';
const KIND_CHECK = 'email_delivery_requests_kind_check';
const HOUR = 60 * 60 * 1000;

const cipher = createEmailPayloadCipher(
  createCliRuntimeSecretProvider().getSnapshot().emailOutbox,
);

function hash(raw: string): string {
  return createHash('sha256').update(raw, 'utf8').digest('hex');
}

async function unsupportedKindCount(): Promise<number> {
  const match = (await getMetrics()).match(
    /^aihub_email_outbox_unsupported_kind_total (\d+)$/m,
  );
  return match === null ? 0 : Number(match[1]);
}

async function resetHandoffSamples(): Promise<number> {
  const match = (await getMetrics()).match(
    /^aihub_email_outbox_first_handoff_seconds_count\{kind="password_reset_email"\} (\d+)$/m,
  );
  return match === null ? 0 : Number(match[1]);
}

const sleep = (ms: number): Promise<void> =>
  // real-timer-ok: the test observes asynchronous PostgreSQL and WAL work.
  new Promise((resolve) => setTimeout(resolve, ms));

interface WalInstanceWorker {
  readonly child: ChildProcess;
  output: string;
  diagnostics: string;
}

function startWalInstanceWorker(
  slotName: string,
  instanceName: string,
  holdDispatch: boolean,
): WalInstanceWorker {
  const child = spawn(
    process.execPath,
    [
      join(process.cwd(), 'node_modules/jest/bin/jest.js'),
      '--config',
      'jest.config.db-worker.cjs',
      '--runInBand',
      '--runTestsByPath',
      join(
        process.cwd(),
        'test/db/auth/email-delivery/outbox/email-outbox-wal-consumer.process.worker.spec.ts',
      ),
    ],
    {
      cwd: process.cwd(),
      env: {
        ...process.env,
        NODE_ENV: 'test',
        EMAIL_WAL_TEST_SLOT: slotName,
        EMAIL_WAL_TEST_INSTANCE: instanceName,
        EMAIL_WAL_TEST_HOLD_DISPATCH: holdDispatch ? '1' : '0',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  const worker: WalInstanceWorker = {
    child,
    output: '',
    diagnostics: '',
  };
  child.stdout?.on('data', (chunk: Buffer) => {
    worker.output += chunk.toString();
  });
  child.stderr?.on('data', (chunk: Buffer) => {
    worker.diagnostics += chunk.toString();
  });
  return worker;
}

async function waitForWalWorkerOutput(
  worker: WalInstanceWorker,
  expected: string,
  timeoutMs = 30_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (worker.output.includes(expected)) return;
    if (worker.child.exitCode !== null || worker.child.signalCode !== null) {
      throw new Error(
        `email WAL process exited before ${expected}: ${worker.diagnostics}`,
      );
    }
    await sleep(25);
  }
  throw new Error(
    `email WAL process did not report ${expected}: ${worker.diagnostics}`,
  );
}

async function killWalInstanceWorker(
  worker: WalInstanceWorker | undefined,
): Promise<void> {
  if (worker?.child.exitCode !== null || worker?.child.signalCode !== null)
    return;
  const exited = once(worker.child, 'exit');
  worker.child.kill('SIGKILL');
  await exited;
}

function deferred(): {
  readonly promise: Promise<void>;
  resolve: () => void;
} {
  let release: (() => void) | undefined;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, resolve: () => release?.() };
}

/** Records when the provider first receives each request. */
class RecordingSender implements EmailSenderPort {
  readonly received = new Map<string, number>();
  readonly idempotencyKeys: string[] = [];
  readonly delays = new Map<string, number>();
  /** Statuses returned to successive calls for one request, then 202. */
  readonly statuses = new Map<string, number[]>();

  async send(
    _message: EmailMessage,
    options?: EmailDispatchOptions,
  ): Promise<EmailProviderResponse> {
    const id = options?.idempotencyKey;
    if (id !== undefined) {
      this.idempotencyKeys.push(id);
      if (!this.received.has(id)) this.received.set(id, Date.now());
      const delay = this.delays.get(id);
      if (delay !== undefined) await sleep(delay);
      const status = this.statuses.get(id)?.shift();
      if (status !== undefined) return { status, retryAfter: undefined };
    }
    return { status: 202, retryAfter: undefined };
  }
}

interface RequestRow {
  readonly id: string;
  readonly kind: string;
  readonly status: string;
  readonly attempts: number;
  readonly payload_ciphertext: string | null;
}

describe('email outbox WAL consumer', () => {
  const pool = createTestPool();
  const client = createPostgresAuthClient(testDatabaseUrl());
  let kindCheck: string;
  let walSlot: string;
  let store: PostgresEmailDispatchStore;
  let sender: RecordingSender;
  let consumer: EmailOutboxWalConsumer | undefined;

  beforeAll(async () => {
    const result = await pool.query<{ definition: string }>(
      `SELECT pg_get_constraintdef(oid) AS definition FROM pg_constraint
       WHERE conname = $1`,
      [KIND_CHECK],
    );
    const definition = result.rows[0]?.definition;
    if (definition === undefined) throw new Error('kind check is missing');
    kindCheck = definition;
    await pool.query(`CREATE PUBLICATION ${PUBLICATION}`);
  });

  beforeEach(async () => {
    await resetIdentityTables(pool);
    walSlot = `aihub_email_consumer_${ulid().toLowerCase()}`;
    await pool.query('SELECT pg_create_logical_replication_slot($1, $2)', [
      walSlot,
      'pgoutput',
    ]);
    store = new PostgresEmailDispatchStore(
      client,
      new PostgresEmailDeliveryRequestRepository(
        createCliRuntimeSecretProvider().getSnapshot().emailOutbox,
      ),
      walSlot,
    );
    sender = new RecordingSender();
  });

  afterEach(async () => {
    await consumer?.onApplicationShutdown();
    consumer = undefined;
    // Shutdown ends the client socket; the walsender exits a moment later and
    // holds the slot active until then (#2181).
    if (!(await waitFor(async () => !(await slotActive()), 5_000))) {
      throw new Error(
        `replication slot ${walSlot} stayed active after shutdown`,
      );
    }
    await pool.query('SELECT pg_drop_replication_slot($1)', [walSlot]);
  });

  afterAll(async () => {
    await pool.query(`DROP PUBLICATION ${PUBLICATION}`);
    await client.close();
    await pool.end();
  });

  async function startConsumer(
    walStore: EmailDispatchWalReadPort = store,
    invitationEmailRateLimiter: AuthRateLimiterPort = allowInvitationEmailRateLimit,
  ): Promise<void> {
    const poller = new EmailDeliveryPoller(
      store,
      new PostgresEmailCredentialRepository(client, findInvitationCredential),
      cipher,
      sender,
      allowSendRateReservation,
      allowProviderOutagePermit,
      () => new Date(),
      { hash },
      {
        owner: `wal-consumer-test-${ulid().toLowerCase()}`,
        invitationEmailRateLimiter,
        onFirstProviderHandoff: recordEmailOutboxFirstHandoff,
      },
    );
    consumer = new EmailOutboxWalConsumer({
      applicationScope: 'production',
      replicationUrl: testDatabaseUrl(),
      store: walStore,
      scheduler: new EmailOutboxPollerScheduler({ poller, enabled: false }),
      slotName: walSlot,
      readConfirmedLsn: () => store.readWalConfirmedLsn(),
    });
    consumer.onModuleInit();
    expect(await waitFor(slotActive, 5_000)).toBe(true);
  }

  async function slotActive(): Promise<boolean> {
    const result = await pool.query<{ active: boolean }>(
      'SELECT active FROM pg_replication_slots WHERE slot_name = $1',
      [walSlot],
    );
    return result.rows[0]?.active === true;
  }

  async function senderPid(): Promise<number | null> {
    const result = await pool.query<{ active_pid: number | null }>(
      'SELECT active_pid FROM pg_replication_slots WHERE slot_name = $1',
      [walSlot],
    );
    return result.rows[0]?.active_pid ?? null;
  }

  async function confirmedLsn(): Promise<string> {
    const lsn = await store.readWalConfirmedLsn();
    if (lsn === null) throw new Error('email WAL slot was not created');
    return lsn;
  }

  async function acknowledgedPast(lsn: string): Promise<boolean> {
    const result = await pool.query<{ acknowledged: boolean }>(
      `SELECT confirmed_flush_lsn > $2::pg_lsn AS acknowledged
       FROM pg_replication_slots WHERE slot_name = $1`,
      [walSlot, lsn],
    );
    return result.rows[0]?.acknowledged === true;
  }

  async function rows(ids: readonly string[]): Promise<RequestRow[]> {
    const result = await pool.query<RequestRow>(
      `SELECT id, kind, status, attempts, payload_ciphertext
       FROM email_delivery_requests WHERE id = ANY($1::text[]) ORDER BY id`,
      [ids],
    );
    return result.rows;
  }

  /** Writes requests and their WAL messages in one commit, as a writer does. */
  async function commit(
    write: (connection: PoolClient) => Promise<readonly string[]>,
  ): Promise<void> {
    const connection = await pool.connect();
    try {
      await connection.query('BEGIN');
      for (const id of await write(connection)) {
        await connection.query(
          'SELECT pg_logical_emit_message(true, $1, $2)::text',
          [EMAIL_DELIVERY_WAL_MESSAGE_PREFIX, id],
        );
      }
      await connection.query('COMMIT');
    } catch (error) {
      await connection.query('ROLLBACK');
      throw error;
    } finally {
      connection.release();
    }
  }

  async function insertRequest(
    connection: PoolClient,
    input: {
      readonly kind: string;
      readonly payload: string | ((id: string) => string);
      readonly attempts?: number;
      readonly lastAttemptAt?: Date | null;
    },
  ): Promise<string> {
    const id = `edr_${ulid()}`;
    await connection.query(
      `INSERT INTO email_delivery_requests
         (id, kind, status, payload_ciphertext, attempts, last_attempt_at, created_at)
       VALUES ($1, $2, 'queued', $3, $4, $5, clock_timestamp())`,
      [
        id,
        input.kind,
        typeof input.payload === 'string' ? input.payload : input.payload(id),
        input.attempts ?? 0,
        input.lastAttemptAt ?? null,
      ],
    );
    return id;
  }

  function sealed(
    kind: EmailDeliveryKind,
    payload: object,
  ): (id: string) => string {
    return (id) => cipher.encrypt(JSON.stringify(payload), { id, kind });
  }

  function notification(connection: PoolClient): Promise<string> {
    const kind = 'password_changed_notification';
    return insertRequest(connection, {
      kind,
      payload: sealed(kind, { email: `person-${ulid()}@example.com` }),
    });
  }

  /** A password reset whose credential is live, so the poller sends it. */
  async function passwordReset(connection: PoolClient): Promise<string> {
    const kind = 'password_reset_email';
    const userId = `usr_${ulid()}`;
    const email = `person-${ulid()}@example.com`;
    const token = `raw-token-${ulid()}`;
    const expiresAt = new Date(Date.now() + HOUR);
    await connection.query(
      `INSERT INTO user_accounts (id, username, status, created_at, updated_at)
       VALUES ($1, $2, 'active', now(), now())`,
      [userId, `user-${userId.slice(4, 16).toLowerCase()}`],
    );
    await connection.query(
      `INSERT INTO auth_identities (
         id, user_account_id, provider, canonical_email, password_hash,
         created_at, updated_at
       ) VALUES ($1, $2, 'password', $3, $4, now(), now())`,
      [`auth_${ulid()}`, userId, email, ARGON2ID_DUMMY_HASH],
    );
    await connection.query(
      `INSERT INTO password_reset_tokens (
         id, user_account_id, token_hash, expires_at, consumed_at, created_at
       ) VALUES ($1, $2, $3, $4, NULL, now())`,
      [`prt_${ulid()}`, userId, hash(token), expiresAt],
    );
    return insertRequest(connection, {
      kind,
      payload: sealed(kind, {
        email,
        token,
        expiresAt: expiresAt.toISOString(),
      }),
    });
  }

  /**
   * Live invitations from one Organization and inviter, each tried once just
   * now, so they wait one minute before their next attempt.
   */
  async function invitationRetryBacklog(
    connection: PoolClient,
    count: number,
    attempts = 1,
  ): Promise<string[]> {
    const kind = 'organization_invite_email';
    const userId = `usr_${ulid()}`;
    const organizationId = `org_${ulid()}`;
    const expiresAt = new Date(Date.now() + HOUR);
    await connection.query(
      `INSERT INTO user_accounts (id, username, status, created_at, updated_at)
       VALUES ($1, $2, 'active', now(), now())`,
      [userId, `user-${userId.slice(4, 16).toLowerCase()}`],
    );
    await connection.query(
      'INSERT INTO organizations (id, name, status) VALUES ($1, $2, $3)',
      [organizationId, `Organization ${organizationId}`, 'active'],
    );
    const ids: string[] = [];
    for (let index = 0; index < count; index += 1) {
      const email = `invitee-${ulid().toLowerCase()}@example.com`;
      const token = `raw-token-${ulid()}`;
      await connection.query(
        `INSERT INTO organization_invitations (
           id, organization_id, email, role, invited_by, token_hash,
           expires_at, consumed_at, created_at
         ) VALUES ($1, $2, $3, 'member', $4, $5, $6, NULL, now())`,
        [
          `oiv_${ulid()}`,
          organizationId,
          email,
          userId,
          hash(token),
          expiresAt,
        ],
      );
      const id = `edr_${ulid()}`;
      await connection.query(
        `INSERT INTO email_delivery_requests (
           id, kind, status, payload_ciphertext, attempts, last_attempt_at,
           created_at, organization_id, inviter_id
         ) VALUES ($1, $2, 'queued', $3, $6, $7,
                   clock_timestamp(), $4, $5)`,
        [
          id,
          kind,
          sealed(kind, {
            email,
            token,
            expiresAt: expiresAt.toISOString(),
            organizationName: 'Resonance',
            role: 'member',
          })(id),
          organizationId,
          userId,
          attempts,
          attempts === 0 ? null : new Date(),
        ],
      );
      ids.push(id);
    }
    return ids;
  }

  async function createdAtMs(id: string): Promise<number> {
    const result = await pool.query<{ created_at: Date }>(
      'SELECT created_at FROM email_delivery_requests WHERE id = $1',
      [id],
    );
    const createdAt = result.rows[0]?.created_at;
    if (createdAt === undefined) throw new Error(`request ${id} is missing`);
    return createdAt.getTime();
  }

  it('hands a reset to the provider within one second when there is no backlog', async () => {
    const samplesBefore = await resetHandoffSamples();
    await startConsumer();
    let resetId = '';
    await commit(async (connection) => {
      resetId = await passwordReset(connection);
      return [resetId];
    });

    expect(await waitFor(() => sender.received.has(resetId), 5_000)).toBe(true);
    const latencyMs =
      (sender.received.get(resetId) ?? 0) - (await createdAtMs(resetId));
    process.stdout.write(`healthy reset handoff latency: ${latencyMs} ms\n`);
    expect(latencyMs).toBeLessThanOrEqual(1_000);
    // The sample is recorded once the provider response is durable.
    expect(
      await waitFor(
        async () => (await resetHandoffSamples()) === samplesBefore + 1,
        5_000,
      ),
    ).toBe(true);
  }, 30_000);

  it('hands a reset to the provider within 12 seconds behind a retry backlog and a reconnect, then drains the backlog', async () => {
    let slowId = '';
    let backlogIds: string[] = [];
    await commit(async (connection) => {
      backlogIds = await invitationRetryBacklog(connection, 450);
      slowId = await notification(connection);
      return [];
    });
    sender.delays.set(slowId, 5_000);
    await startConsumer();
    const confirmedBeforeDisconnect = await confirmedLsn();
    // One provider call is in flight, for five seconds, when the reconnect starts.
    expect(await waitFor(() => sender.received.has(slowId), 5_000)).toBe(true);
    await pool.query(
      `SELECT pg_terminate_backend(active_pid) FROM pg_replication_slots
       WHERE slot_name = $1`,
      [walSlot],
    );
    expect(await waitFor(async () => !(await slotActive()), 5_000)).toBe(true);
    expect(await confirmedLsn()).toBe(confirmedBeforeDisconnect);

    // The reset becomes eligible while the consumer is reconnecting.
    let resetId = '';
    await commit(async (connection) => {
      resetId = await passwordReset(connection);
      return [resetId];
    });

    expect(await waitFor(() => sender.received.has(resetId), 15_000)).toBe(
      true,
    );
    const latencyMs =
      (sender.received.get(resetId) ?? 0) - (await createdAtMs(resetId));
    process.stdout.write(`backlog reset handoff latency: ${latencyMs} ms\n`);
    expect(latencyMs).toBeLessThanOrEqual(12_000);
    const backlog = await rows(backlogIds);
    expect(backlog).toHaveLength(450);
    expect(
      backlog.every((row) => row.status === 'queued' && row.attempts === 1),
    ).toBe(true);
    expect(new Set(sender.idempotencyKeys)).toEqual(new Set([slowId, resetId]));
    expect(sender.idempotencyKeys.filter((id) => id === slowId)).toHaveLength(
      1,
    );
    expect(sender.idempotencyKeys.filter((id) => id === resetId)).toHaveLength(
      1,
    );

    // Once the one-minute retry delay passes, the backlog drains through the
    // provider, each request handed off once.
    // real-timer-ok: the drain waits on the production one-minute retry delay.
    const drained = await waitFor(
      async () =>
        (await rows(backlogIds)).every(
          (row) => row.status === 'provider_accepted',
        ),
      150_000,
    );
    expect(drained).toBe(true);
    expect(sender.idempotencyKeys).toHaveLength(452);
    expect(new Set(sender.idempotencyKeys).size).toBe(452);
    expect(
      await waitFor(() => acknowledgedPast(confirmedBeforeDisconnect), 5_000),
    ).toBe(true);
  }, 240_000);

  it('keeps one sender through sender-timeout windows while admission backpressure holds', async () => {
    // Shorten the timeout this database hands to a new walsender; the
    // consumer reads it on connect and must keep up with it (#2171).
    await pool.query(
      `DO $$ BEGIN
         EXECUTE format(
           'ALTER DATABASE %I SET wal_sender_timeout = %L',
           current_database(), '6s'
         );
       END $$`,
    );
    try {
      let backlogIds: string[] = [];
      await commit(async (connection) => {
        backlogIds = await invitationRetryBacklog(connection, 450);
        return [];
      });
      const reads: Array<readonly string[]> = [];
      await startConsumer({
        queuedIds: (input) => {
          reads.push(input.kinds);
          return store.queuedIds(input);
        },
        readKinds: (ids) => store.readKinds(ids),
        readDispatchStates: (ids) => store.readDispatchStates(ids),
        readDispatchState: (id) => store.readDispatchState(id),
      });
      // Startup reconciliation holds all 450 routine positions until their
      // one-minute retry timers fire, one hundred at a time.
      expect(
        await waitFor(
          () =>
            reads.filter(([kind]) => kind === 'organization_invite_email')
              .length >= 5,
          15_000,
        ),
      ).toBe(true);
      const pid = await senderPid();
      expect(pid).not.toBeNull();
      // The last position the slot durably confirmed before the held commit.
      const safeLsn = await confirmedLsn();

      // A 451st routine commit waits for a routine position.
      let blockedId = '';
      await commit(async (connection) => {
        blockedId = (await invitationRetryBacklog(connection, 1, 0))[0] ?? '';
        return [blockedId];
      });
      // The reset committed behind it is admitted into protected capacity
      // while the blocked handler keeps the stream paused.
      let resetId = '';
      await commit(async (connection) => {
        resetId = await passwordReset(connection);
        return [resetId];
      });

      // More than two real sender-timeout windows (6s each): the same backend
      // must still own the slot, and liveness must not pass the held commit.
      for (let tick = 0; tick < 3; tick += 1) {
        // real-timer-ok: a walsender timeout only elapses in real time.
        await sleep(5_000);
        expect(await senderPid()).toBe(pid);
        // Liveness repeats the safe prefix; it never acknowledges the held
        // commit or its unfinished request.
        expect(await acknowledgedPast(safeLsn)).toBe(false);
        expect(sender.received.has(blockedId)).toBe(false);
      }
      expect(await slotActive()).toBe(true);
      expect((await rows([blockedId]))[0]?.status).toBe('queued');
      expect(await waitFor(() => sender.received.has(resetId), 10_000)).toBe(
        true,
      );

      // Capacity frees at the one-minute retry, so the held commit and the
      // backlog drain without a reconnect.
      expect(await waitFor(() => sender.received.has(blockedId), 90_000)).toBe(
        true,
      );
      expect(await waitFor(() => acknowledgedPast(safeLsn), 30_000)).toBe(true);
      expect(
        await waitFor(
          async () =>
            (await rows(backlogIds)).every(
              (row) => row.status === 'provider_accepted',
            ),
          // The shared send-rate limiter paces 450 handoffs at ten per second.
          120_000,
        ),
      ).toBe(true);
      expect(await senderPid()).toBe(pid);
    } finally {
      await pool.query(
        `DO $$ BEGIN
           EXECUTE format(
             'ALTER DATABASE %I RESET wal_sender_timeout', current_database()
           );
         END $$`,
      );
    }
  }, 240_000);

  it('reports a second process as standby and drains its queue after failover', async () => {
    const activeName = `email-wal-active-${ulid().toLowerCase()}`;
    const standbyName = `email-wal-standby-${ulid().toLowerCase()}`;
    let activeWorker: WalInstanceWorker | undefined = startWalInstanceWorker(
      walSlot,
      activeName,
      true,
    );
    let standbyWorker: WalInstanceWorker | undefined;
    try {
      await waitForWalWorkerOutput(
        activeWorker,
        `EMAIL_WAL_STATE:${activeName}:active`,
      );
      expect(await waitFor(slotActive, 5_000)).toBe(true);
      const originalPid = await senderPid();
      expect(originalPid).not.toBeNull();

      standbyWorker = startWalInstanceWorker(walSlot, standbyName, false);
      await waitForWalWorkerOutput(
        standbyWorker,
        `EMAIL_WAL_STATE:${standbyName}:standby`,
      );
      expect(await senderPid()).toBe(originalPid);

      let requestId = '';
      await commit(async (connection) => {
        requestId = await notification(connection);
        return [requestId];
      });
      await waitForWalWorkerOutput(
        activeWorker,
        `EMAIL_WAL_DISPATCH_HELD:${requestId}`,
      );
      expect(await rows([requestId])).toMatchObject([
        { status: 'queued', attempts: 0 },
      ]);

      const stoppedAt = Date.now();
      await killWalInstanceWorker(activeWorker);
      activeWorker = undefined;
      const failoverBoundMs = RECONNECT_DELAY_MS + 2_000;
      await waitForWalWorkerOutput(
        standbyWorker,
        `EMAIL_WAL_STATE:${standbyName}:active`,
        failoverBoundMs,
      );
      expect(Date.now() - stoppedAt).toBeLessThanOrEqual(failoverBoundMs);
      const drained = await waitFor(
        async () =>
          (await rows([requestId]))[0]?.status === 'provider_accepted',
        failoverBoundMs,
      );
      if (!drained) {
        const row = (await rows([requestId]))[0];
        throw new Error(
          `failover did not drain request, status=${row?.status}, attempts=${row?.attempts}; output=${standbyWorker.output.slice(-1_500)}; diagnostics=${standbyWorker.diagnostics.slice(-1_500)}`,
        );
      }
      expect(await rows([requestId])).toMatchObject([
        { status: 'provider_accepted', attempts: 1, payload_ciphertext: null },
      ]);
    } finally {
      await killWalInstanceWorker(activeWorker);
      await killWalInstanceWorker(standbyWorker);
    }
  }, 60_000);

  it.each([
    ['organization_invite_email', 451],
    ['verification_email', 500],
  ] as const)(
    'does not strand a reset behind %s overflow in startup reconciliation or WAL',
    async (kind, count) => {
      const backlogIds: string[] = [];
      await commit(async (connection) => {
        for (let index = 0; index < count; index += 1) {
          backlogIds.push(
            await insertRequest(connection, {
              kind,
              payload: 'retry-backlog',
              attempts: 1,
              lastAttemptAt: new Date(),
            }),
          );
        }
        return backlogIds;
      });
      await startConsumer();
      let resetId = '';
      await commit(async (connection) => {
        resetId = await passwordReset(connection);
        return [resetId];
      });
      expect(await waitFor(() => sender.received.has(resetId), 12_000)).toBe(
        true,
      );
      expect(
        (sender.received.get(resetId) ?? 0) - (await createdAtMs(resetId)),
      ).toBeLessThanOrEqual(12_000);
      expect(
        (await rows(backlogIds)).every(
          (row) => row.status === 'queued' && row.attempts === 1,
        ),
      ).toBe(true);
    },
    30_000,
  );

  it('acknowledges supported work while preserving an unknown kind, and dispatches it after roll-forward', async () => {
    await pool.query(
      `ALTER TABLE email_delivery_requests DROP CONSTRAINT ${KIND_CHECK}`,
    );
    let supportedId = '';
    let unknownId = '';
    let preStartId = '';
    try {
      // Queued before the N-1 consumer starts, so only its startup
      // reconciliation can meet this row.
      const connection = await pool.connect();
      try {
        preStartId = await insertRequest(connection, {
          kind: FUTURE_KIND,
          payload: 'future-payload',
        });
      } finally {
        connection.release();
      }
      await startConsumer();
      const initialLsn = await confirmedLsn();
      await commit(async (connection) => {
        supportedId = await notification(connection);
        unknownId = await insertRequest(connection, {
          kind: FUTURE_KIND,
          payload: 'future-payload',
        });
        return [supportedId, unknownId];
      });

      expect(
        await waitFor(() => sender.received.has(supportedId), 10_000),
      ).toBe(true);
      expect(await waitFor(() => acknowledgedPast(initialLsn), 5_000)).toBe(
        true,
      );
      expect(sender.idempotencyKeys).toEqual([supportedId]);
      expect(await rows([supportedId, unknownId, preStartId])).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            id: supportedId,
            status: 'provider_accepted',
            attempts: 1,
            payload_ciphertext: null,
          }),
          expect.objectContaining({
            id: unknownId,
            kind: FUTURE_KIND,
            status: 'queued',
            attempts: 0,
            payload_ciphertext: 'future-payload',
          }),
          expect.objectContaining({
            id: preStartId,
            kind: FUTURE_KIND,
            status: 'queued',
            attempts: 0,
            payload_ciphertext: 'future-payload',
          }),
        ]),
      );

      // Later supported work still flows past the skipped row.
      let laterId = '';
      await commit(async (connection) => {
        laterId = await notification(connection);
        return [laterId];
      });
      expect(await waitFor(() => sender.received.has(laterId), 10_000)).toBe(
        true,
      );
      expect(sender.idempotencyKeys).not.toContain(unknownId);
      expect(sender.idempotencyKeys).not.toContain(preStartId);

      // Roll-forward: the next release knows the kind, and its startup
      // reconciliation finds the preserved row.
      await consumer?.onApplicationShutdown();
      consumer = undefined;
      const rolledKind = 'password_changed_notification';
      for (const id of [unknownId, preStartId]) {
        await pool.query(
          `UPDATE email_delivery_requests SET kind = $2, payload_ciphertext = $3
           WHERE id = $1`,
          [
            id,
            rolledKind,
            sealed(rolledKind, { email: 'rolled@example.com' })(id),
          ],
        );
      }
      await startConsumer();
      expect(
        await waitFor(
          () =>
            sender.received.has(unknownId) && sender.received.has(preStartId),
          10_000,
        ),
      ).toBe(true);
      for (const id of [unknownId, preStartId]) {
        expect(sender.idempotencyKeys.filter((key) => key === id)).toHaveLength(
          1,
        );
      }
    } finally {
      await pool.query('DELETE FROM email_delivery_requests WHERE kind = $1', [
        FUTURE_KIND,
      ]);
      await pool.query(
        `ALTER TABLE email_delivery_requests ADD CONSTRAINT ${KIND_CHECK} ${kindCheck}`,
      );
    }
  }, 60_000);

  it('holds a mixed checkpoint while its supported request retries, then acknowledges it', async () => {
    const retryKind = 'future_retry_kind';
    await pool.query(
      `ALTER TABLE email_delivery_requests DROP CONSTRAINT ${KIND_CHECK}`,
    );
    const warn = jest.spyOn(Logger.prototype, 'warn');
    try {
      const countBefore = await unsupportedKindCount();
      await startConsumer();
      const initialLsn = await confirmedLsn();
      let supportedId = '';
      const unknownIds: string[] = [];
      await commit(async (connection) => {
        supportedId = await notification(connection);
        for (let index = 0; index < 2; index += 1) {
          unknownIds.push(
            await insertRequest(connection, {
              kind: retryKind,
              payload: 'future-payload',
            }),
          );
        }
        sender.statuses.set(supportedId, [503]);
        return [supportedId, ...unknownIds];
      });

      expect(
        await waitFor(
          () => sender.idempotencyKeys.includes(supportedId),
          10_000,
        ),
      ).toBe(true);
      // The supported request is queued for retry, so the commit stays open.
      expect(await acknowledgedPast(initialLsn)).toBe(false);
      expect(
        await waitFor(
          () =>
            sender.idempotencyKeys.filter((id) => id === supportedId).length ===
            2,
          15_000,
        ),
      ).toBe(true);
      expect(await waitFor(() => acknowledgedPast(initialLsn), 5_000)).toBe(
        true,
      );

      expect(await unsupportedKindCount()).toBe(countBefore + 2);
      const warnings = warn.mock.calls.filter(
        ([entry]) =>
          typeof entry === 'object' &&
          entry !== null &&
          (entry as { event?: unknown }).event ===
            'email_outbox_unsupported_kind' &&
          (entry as { kind?: unknown }).kind === retryKind,
      );
      expect(warnings).toHaveLength(1);
      expect(JSON.stringify(warnings)).not.toContain('future-payload');
      expect(
        sender.idempotencyKeys.filter((id) => unknownIds.includes(id)),
      ).toEqual([]);
      const unknownRows = await rows(unknownIds);
      expect(unknownRows.map(({ id }) => id)).toEqual([...unknownIds].sort());
      expect(
        unknownRows.every(
          (row) =>
            row.status === 'queued' &&
            row.attempts === 0 &&
            row.payload_ciphertext === 'future-payload',
        ),
      ).toBe(true);
    } finally {
      warn.mockRestore();
      await pool.query('DELETE FROM email_delivery_requests WHERE kind = $1', [
        retryKind,
      ]);
      await pool.query(
        `ALTER TABLE email_delivery_requests ADD CONSTRAINT ${KIND_CHECK} ${kindCheck}`,
      );
    }
  }, 60_000);

  it('ranks reconciliation candidates by priority, then invitation fair share, then FIFO', async () => {
    const connection = await pool.connect();
    const insert = async (
      kind: EmailDeliveryKind,
      group: { organizationId: string; inviterId: string } | null,
    ): Promise<string> => {
      const id = `edr_${ulid()}`;
      await connection.query(
        `INSERT INTO email_delivery_requests (
           id, kind, status, payload_ciphertext, attempts, created_at,
           organization_id, inviter_id
         ) VALUES ($1, $2, 'queued', 'sealed', 0, clock_timestamp(), $3, $4)`,
        [id, kind, group?.organizationId ?? null, group?.inviterId ?? null],
      );
      return id;
    };
    const busy: string[] = [];
    let quiet: string[] = [];
    let verificationId = '';
    let resetId = '';
    try {
      const busyGroup = {
        organizationId: `org_${ulid()}`,
        inviterId: `usr_${ulid()}`,
      };
      const quietGroup = {
        organizationId: `org_${ulid()}`,
        inviterId: `usr_${ulid()}`,
      };
      for (let index = 0; index < 6; index += 1) {
        busy.push(await insert('organization_invite_email', busyGroup));
      }
      quiet = [
        await insert('organization_invite_email', quietGroup),
        await insert('organization_invite_email', quietGroup),
      ];
      verificationId = await insert('verification_email', null);
      resetId = await insert('password_reset_email', null);
    } finally {
      connection.release();
    }

    const ids = await store.queuedIds({
      kinds: [
        'verification_email',
        'password_reset_email',
        'organization_invite_email',
      ],
      excludeIds: [busy[0] ?? ''],
      limit: 6,
    });

    // A newer reset outranks an older verification; an Organization with a
    // long backlog takes turns with one that has two invitations.
    expect(ids).toEqual([
      resetId,
      verificationId,
      busy[1],
      quiet[0],
      busy[2],
      quiet[1],
    ]);
  }, 30_000);

  it('recovers admission in the middle of a 453-request commit after a protected read fails', async () => {
    const failure = { remaining: 0 };
    const failed = deferred();
    const queuedIdsReads: Array<readonly string[]> = [];
    const walStore: EmailDispatchWalReadPort = {
      queuedIds: async (input) => {
        queuedIdsReads.push(input.kinds);
        if (
          failure.remaining > 0 &&
          input.kinds[0] === 'password_reset_email'
        ) {
          failure.remaining -= 1;
          failed.resolve();
          throw Object.assign(new Error('read dependency unavailable'), {
            code: '08006',
          });
        }
        return store.queuedIds(input);
      },
      readKinds: (ids) => store.readKinds(ids),
      readDispatchStates: (ids) => store.readDispatchStates(ids),
      readDispatchState: (id) => store.readDispatchState(id),
    };
    await startConsumer(walStore);
    // Startup reconciliation reads the three admission classes in order, so
    // the failure is armed only after all three have been observed.
    expect(
      await waitFor(
        () =>
          queuedIdsReads.length >= 3 &&
          new Set(queuedIdsReads.slice(0, 3).map(([kind]) => kind)).size === 3,
        5_000,
      ),
    ).toBe(true);
    const initialLsn = await confirmedLsn();

    let ids: string[] = [];
    failure.remaining = 1;
    await commit(async (connection) => {
      ids = await invitationRetryBacklog(connection, 453);
      return ids;
    });
    await failed.promise;
    const unsettled = (await rows(ids.slice(450))).filter(
      (row) => row.status !== 'provider_accepted',
    );
    expect(unsettled).toHaveLength(3);
    expect(await acknowledgedPast(initialLsn)).toBe(false);

    const settled = await waitFor(
      async () =>
        (await rows(ids)).every((row) => row.status === 'provider_accepted'),
      120_000,
    );
    if (!settled) {
      const finalRows = await rows(ids);
      process.stdout.write(
        `unsettled after recovery: ${JSON.stringify(
          finalRows
            .filter((row) => row.status !== 'provider_accepted')
            .slice(0, 6),
        )} accepted=${finalRows.filter((row) => row.status === 'provider_accepted').length}\n`,
      );
    }
    expect(settled).toBe(true);
    expect(await waitFor(() => acknowledgedPast(initialLsn), 15_000)).toBe(
      true,
    );
    expect(new Set(sender.idempotencyKeys)).toEqual(new Set(ids));
  }, 180_000);

  it('keeps confirmed flush behind an unfinished earlier commit until that commit settles', async () => {
    const limiter = {
      denied: true,
      consume: async () =>
        limiter.denied
          ? { allowed: false as const, retryAfterMs: 5_000 }
          : { allowed: true as const },
      check: async () =>
        limiter.denied
          ? { allowed: false as const, retryAfterMs: 5_000 }
          : { allowed: true as const },
    };
    await startConsumer(store, limiter);
    const initialLsn = await confirmedLsn();
    let earlyId = '';
    let laterId = '';
    await commit(async (connection) => {
      earlyId = (await invitationRetryBacklog(connection, 1, 0))[0] ?? '';
      return [earlyId];
    });
    // real-timer-ok: the poller leaves the recipient-rate-limited row queued.
    await sleep(1_500);
    expect(sender.idempotencyKeys).not.toContain(earlyId);
    await commit(async (connection) => {
      laterId = await passwordReset(connection);
      return [laterId];
    });
    expect(
      await waitFor(
        async () => (await rows([laterId]))[0]?.status === 'provider_accepted',
        10_000,
      ),
    ).toBe(true);

    // A terminal later commit must not advance the slot past the unfinished one.
    expect(await acknowledgedPast(initialLsn)).toBe(false);

    limiter.denied = false;
    expect(
      await waitFor(
        async () => (await rows([earlyId]))[0]?.status === 'provider_accepted',
        30_000,
      ),
    ).toBe(true);
    expect(await waitFor(() => acknowledgedPast(initialLsn), 5_000)).toBe(true);
    expect(new Set(sender.idempotencyKeys)).toEqual(
      new Set([earlyId, laterId]),
    );
  }, 120_000);
});
