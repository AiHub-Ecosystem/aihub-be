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
import { createEmailPayloadCipher } from '@/modules/auth/email-delivery/infrastructure/payload-cipher/email-payload-cipher';
import { PostgresEmailCredentialRepository } from '@/modules/auth/email-delivery/infrastructure/postgres/postgres-email-credential.repository';
import { PostgresEmailDailySendBudget } from '@/modules/auth/email-delivery/infrastructure/postgres/postgres-email-daily-send-budget';
import { ResendEmailSender } from '@/modules/auth/email-delivery/infrastructure/resend/resend-email.sender';
import {
  createTestPool,
  resetIdentityTables,
  testDatabaseUrl,
} from '../../../shared/database';
import {
  type PostgresAuthClient,
  createPostgresAuthClient,
} from '../../postgres-auth.client';
import { allowProviderOutagePermit } from '../email-dispatch-permits';

export const AT = new Date('2026-12-07T12:00:00.000Z');
export const PREVIOUS_AT = new Date(AT.getTime() - 360_000);
export const RETRY_AT = new Date(AT.getTime() + 120_000);
export const LEASE_END = new Date(
  AT.getTime() + EmailDeliveryPoller.leaseMsFor(10),
);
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
  await once(server, 'listening');
  const address = server.address();
  if (address === null || typeof address === 'string')
    throw new Error('fixture is not listening');
  return {
    url: `http://127.0.0.1:${address.port}`,
    calls,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) =>
          error === undefined ? resolve() : reject(error),
        );
        server.closeAllConnections();
      }),
  };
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
  readonly onTerminalFailure?: (failure: {
    readonly id: string;
    readonly errorCode: string;
  }) => void;
}): EmailDeliveryPoller {
  const sender = new ResendEmailSender(
    { apiKey: 'local-fixture-only' },
    'fixture@example.test',
    (_url, init) => fetch(input.url, init),
  );
  return new EmailDeliveryPoller(
    input.store,
    new PostgresEmailCredentialRepository(input.client),
    cipher,
    sender,
    input.sendRateLimiter ?? { reserve: async () => ({ reserved: true }) },
    input.circuit ?? allowProviderOutagePermit,
    input.now,
    { hash: (raw) => createHash('sha256').update(raw).digest('hex') },
    {
      owner: input.owner,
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

export function leaseDatabase() {
  const pool = createTestPool();
  const client = createPostgresAuthClient(testDatabaseUrl());
  const store = PostgresEmailDispatchStore.withKeyring(client, secrets);
  return {
    pool,
    client,
    store,
    reset: () => resetIdentityTables(pool),
    close: async () => {
      await client.close();
      await pool.end();
    },
  };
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
    // real-timer-ok: bounds child startup and explicit stdout synchronization, not a fault schedule.
    const timer = setTimeout(
      () =>
        finish(new Error(`worker did not reach ${boundary}: ${diagnostics}`)),
      45_000,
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
