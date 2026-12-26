import { type ServerResponse, createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

import { SheddingGovernorScheduler } from '@/modules/gateway/admission/infrastructure/shedding/shedding-governor.scheduler';
import { SheddingLevelStore } from '@/modules/gateway/admission/infrastructure/shedding/shedding-level.store';
import {
  DownstreamHttpClient,
  MAX_CONCURRENT_REQUESTS_PER_ORIGIN,
} from '@/modules/gateway/dispatch/infrastructure/http/downstream-http.client';
import {
  GRADIENT2_DEFAULT_CONFIG,
  type Gradient2Config,
} from '@/modules/gateway/dispatch/infrastructure/protection/gradient2-concurrency-limiter';

export interface HeldServer {
  readonly origin: string;
  readonly arrivals: string[];
  answerNext(): void;
  /** Resolves once `count` requests have reached the server. */
  arrived(count: number): Promise<void>;
  stop(): Promise<void>;
}

/** A server that answers only when told, recording which caller arrived. */
export async function createHeldServer(): Promise<HeldServer> {
  const arrivals: string[] = [];
  const held: ServerResponse[] = [];
  const waiters: (() => void)[] = [];
  const server = createServer((request, response) => {
    arrivals.push(
      new URL(request.url ?? '/', 'http://x').searchParams.get('who') ?? '',
    );
    held.push(response);
    waiters.splice(0).forEach((wake) => wake());
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    arrivals,
    answerNext(): void {
      const response = held.shift();
      response?.writeHead(200, { 'content-type': 'application/json' });
      response?.end('{}');
    },
    async arrived(count: number): Promise<void> {
      while (arrivals.length < count) {
        await new Promise<void>((wake) => waiters.push(wake));
      }
    },
    async stop(): Promise<void> {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    },
  };
}

/** Only elapsed time shows that no further request was admitted. */
export function quietPeriod(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 20)); // real-timer-ok: a request that was not admitted leaves no event to await
}

export function settle(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => undefined,
    (error: unknown) => error,
  );
}

export function sendHeldRequest(
  client: DownstreamHttpClient,
  who: string,
  organizationId: string | undefined,
  deadlineMs = 30_000,
  signal: AbortSignal = AbortSignal.timeout(30_000),
): Promise<unknown> {
  const sent = client.request(
    { method: 'POST', path: `/grade?who=${who}`, body: {} },
    {
      requestId: `req_${who}`,
      deadlineMs,
      signal,
      ...(organizationId === undefined ? {} : { organizationId }),
      environment: 'production' as const,
    },
  );
  // Refusals settle before a test awaits them; they are asserted, not lost.
  sent.catch(() => undefined);
  return sent;
}

export interface HeldDownstreamHarness {
  readonly server: HeldServer;
  readonly client: DownstreamHttpClient;
  readonly pending: Promise<unknown>[];
  readonly send: (
    who: string,
    organizationId: string | undefined,
    deadlineMs?: number,
    signal?: AbortSignal,
  ) => Promise<unknown>;
}

/** Runs a held-server downstream test with shared Gradient2 config and cleanup. */
export async function withHeldDownstreamClient(
  concurrencyConfig: Partial<Gradient2Config>,
  run: (harness: HeldDownstreamHarness) => Promise<void>,
): Promise<void> {
  const server = await createHeldServer();
  const client = new DownstreamHttpClient(
    server.origin,
    undefined,
    {},
    {
      ...GRADIENT2_DEFAULT_CONFIG,
      ...concurrencyConfig,
    },
  );
  const pending: Promise<unknown>[] = [];
  const send = (
    who: string,
    organizationId: string | undefined,
    deadlineMs = 30_000,
    signal: AbortSignal = AbortSignal.timeout(30_000),
  ): Promise<unknown> =>
    sendHeldRequest(client, who, organizationId, deadlineMs, signal);

  try {
    await run({ server, client, pending, send });
  } finally {
    await server.stop();
    await Promise.allSettled(pending);
    await client.close();
  }
}

export interface DownshiftedSheddingHarness extends HeldDownstreamHarness {
  readonly level: SheddingLevelStore;
  readonly scheduler: SheddingGovernorScheduler;
}

/**
 * Seeds a 20-slot origin, fills org_a to its ceiling (17), and completes
 * `completions` requests at the 0.5 gradient floor to trigger a downshift.
 */
export async function withDownshiftedSheddingClient(
  completions: number,
  run: (harness: DownshiftedSheddingHarness) => Promise<void>,
): Promise<void> {
  await withHeldDownstreamClient(
    {
      initialLimit: MAX_CONCURRENT_REQUESTS_PER_ORIGIN,
      minLimit: 2,
      maxLimit: MAX_CONCURRENT_REQUESTS_PER_ORIGIN,
      rttTolerance: 0.001,
    },
    async (base) => {
      const level = new SheddingLevelStore(undefined, {
        warn: () => undefined,
        log: () => undefined,
      });
      const scheduler = new SheddingGovernorScheduler(
        () => base.client.concurrencySnapshot(),
        level,
        () => 0,
      );

      for (let i = 0; i < 10; i += 1) {
        const warmup = base.send(`W${i}`, 'org_warmup');
        await base.server.arrived(i + 1);
        base.server.answerNext();
        await warmup;
      }

      for (let i = 0; i < 17; i += 1) {
        base.pending.push(base.send(`A${i}`, 'org_a'));
      }
      await base.server.arrived(27);

      for (let i = 0; i < completions; i += 1) {
        base.server.answerNext();
      }
      await Promise.allSettled(base.pending.slice(0, completions));

      await run({ ...base, level, scheduler });
    },
  );
}
