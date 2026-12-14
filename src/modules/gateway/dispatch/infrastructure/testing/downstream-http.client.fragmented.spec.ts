import { createServer } from 'node:http';
import type { AddressInfo, Server, Socket } from 'node:net';
import { setFlagsFromString } from 'node:v8';
import { createContext, runInContext } from 'node:vm';
import { Pool } from 'undici/index.js';

import { AppError } from '@/common/errors/app-error';
import {
  DownstreamHttpClient,
  MAX_CONCURRENT_REQUESTS_PER_ORIGIN,
} from '@/modules/gateway/dispatch/infrastructure/http/downstream-http.client';

const LIMIT = 64 * 1024;
const HALF = LIMIT / 2;
// Writing's configured per-operation limit (WRITING_RESPONSE_MAX_BYTES).
const WRITING_LIMIT = 256 * 1024;
const WRITING_HALF = WRITING_LIMIT / 2;
const JSON_TYPE = { 'content-type': 'application/json' };
const FRAGMENT_OVERHEAD_SLACK_BYTES = 512 * 1024;
const RETAINED_CEILING_BYTES = 1024 * 1024;
const AT_LIMIT_SLACK_BYTES = 512 * 1024;
const AT_LIMIT_CEILING_BYTES = 2 * 1024 * 1024;
const CONCURRENT_BODY_BYTES = 16 * 1024;
const CONCURRENT_HALF = CONCURRENT_BODY_BYTES / 2;
const CONCURRENT_FRAGMENT_BYTES = 8;
const CONCURRENT_RETAINED_CEILING_BYTES = 1024 * 1024;

/** A body of exactly `bytes` ASCII bytes that is one valid JSON document. */
function jsonOfSize(bytes: number): string {
  return `{"t":"${'a'.repeat(bytes - 8)}"}`;
}

type RuntimeGlobals = {
  gc?: () => void;
  Bun?: { gc?: (force?: boolean) => unknown };
};

let v8Gc: (() => void) | undefined;
let v8GcResolved = false;

function forceGc(): void {
  const runtime = globalThis as RuntimeGlobals;
  if (typeof runtime.gc === 'function') {
    runtime.gc();
    return;
  }
  if (typeof runtime.Bun?.gc === 'function') {
    runtime.Bun.gc(true);
    return;
  }
  if (!v8GcResolved) {
    // Exposing gc is a one-time resolution, so cache the function instead
    // of re-resolving per call. A fresh context is used because the Jest
    // sandbox context was created before the flag existed and has no gc.
    v8GcResolved = true;
    try {
      setFlagsFromString('--expose_gc');
      v8Gc = runInContext('gc', createContext({})) as () => void;
    } catch {
      v8Gc = undefined;
    }
  }
  if (v8Gc === undefined) {
    // A heap sample taken without a collection measures garbage, not
    // retention, so an unavailable GC must fail the test, not pass it.
    throw new Error(
      'forced GC unavailable: heap-retention measurement would be meaningless',
    );
  }
  v8Gc();
}

function heapAfterGc(): number {
  forceGc();
  forceGc();
  return process.memoryUsage().heapUsed;
}

interface Deferred {
  promise: Promise<void>;
  resolve: () => void;
}

function deferred(): Deferred {
  let resolve = (): void => undefined;
  const promise = new Promise<void>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

/** Writes `text` one macrotask apart so the loopback socket delivers it in tiny segments. */
function writeFragmented(
  write: (chunk: string) => void,
  text: string,
  fragmentBytes: number,
  onDone: () => void,
): void {
  let offset = 0;
  const step = (): void => {
    write(text.slice(offset, offset + fragmentBytes));
    offset += fragmentBytes;
    if (offset < text.length) {
      setImmediate(step);
    } else {
      onDone();
    }
  };
  step();
}

async function startStub(withSharedPool: boolean) {
  const body = jsonOfSize(LIMIT);
  const bodyAtWritingLimit = jsonOfSize(WRITING_LIMIT);
  const overBody = jsonOfSize(2048);
  const concurrentBody = jsonOfSize(CONCURRENT_BODY_BYTES);
  const sockets = new Set<Socket>();
  let pausedSent = deferred();
  let pausedRelease = deferred();
  let inFlight = 0;
  let maxInFlight = 0;
  const barrier = deferred();
  const concurrentPaused = deferred();
  const concurrentRelease = deferred();
  const overCancelled = deferred();

  const server: Server = createServer((request, response) => {
    response.on('error', () => undefined);
    const path = String(request.url);
    const noDelay = (): void => {
      response.socket?.setNoDelay(true);
    };
    switch (path) {
      case '/ok':
        response.writeHead(200, JSON_TYPE);
        response.end('{"ok":true}');
        return;
      case '/coalesced':
        response.writeHead(200, {
          ...JSON_TYPE,
          'content-length': String(LIMIT),
        });
        response.end(body);
        return;
      case '/coalesced-paused':
        response.writeHead(200, {
          ...JSON_TYPE,
          'content-length': String(LIMIT),
        });
        response.write(body.slice(0, HALF));
        pausedSent.resolve();
        void pausedRelease.promise.then(() => response.end(body.slice(HALF)));
        return;
      case '/fragmented':
        noDelay();
        response.writeHead(200, {
          ...JSON_TYPE,
          'content-length': String(LIMIT),
        });
        writeFragmented(
          (chunk) => void response.write(chunk),
          body,
          1,
          () => response.end(),
        );
        return;
      case '/fragmented-paused':
        noDelay();
        response.writeHead(200, {
          ...JSON_TYPE,
          'content-length': String(LIMIT),
        });
        writeFragmented(
          (chunk) => void response.write(chunk),
          body.slice(0, HALF),
          1,
          () => {
            pausedSent.resolve();
            void pausedRelease.promise.then(() =>
              response.end(body.slice(HALF)),
            );
          },
        );
        return;
      case '/coalesced-paused-at-limit':
        response.writeHead(200, {
          ...JSON_TYPE,
          'content-length': String(WRITING_LIMIT),
        });
        response.write(bodyAtWritingLimit.slice(0, WRITING_HALF));
        pausedSent.resolve();
        void pausedRelease.promise.then(() =>
          response.end(bodyAtWritingLimit.slice(WRITING_HALF)),
        );
        return;
      case '/fragmented-paused-at-limit':
        noDelay();
        response.writeHead(200, {
          ...JSON_TYPE,
          'content-length': String(WRITING_LIMIT),
        });
        writeFragmented(
          (chunk) => void response.write(chunk),
          bodyAtWritingLimit.slice(0, WRITING_HALF),
          1,
          () => {
            pausedSent.resolve();
            void pausedRelease.promise.then(() =>
              response.end(bodyAtWritingLimit.slice(WRITING_HALF)),
            );
          },
        );
        return;
      case '/fragmented-over':
        noDelay();
        response.once('close', () => overCancelled.resolve());
        response.writeHead(200, {
          ...JSON_TYPE,
          'content-length': String(overBody.length),
        });
        writeFragmented(
          (chunk) => void response.write(chunk),
          overBody,
          1,
          () => response.end(),
        );
        return;
      case '/concurrent':
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        if (inFlight === MAX_CONCURRENT_REQUESTS_PER_ORIGIN) {
          barrier.resolve();
        }
        noDelay();
        response.writeHead(200, {
          ...JSON_TYPE,
          'content-length': String(CONCURRENT_BODY_BYTES),
        });
        void barrier.promise.then(() =>
          writeFragmented(
            (chunk) => void response.write(chunk),
            concurrentBody.slice(0, CONCURRENT_HALF),
            CONCURRENT_FRAGMENT_BYTES,
            () => {
              concurrentPaused.resolve();
              void concurrentRelease.promise.then(() => {
                inFlight -= 1;
                return response.end(concurrentBody.slice(CONCURRENT_HALF));
              });
            },
          ),
        );
        return;
      default:
        response.writeHead(404, JSON_TYPE);
        response.end('{}');
    }
  });
  server.on('connection', (socket: Socket) => sockets.add(socket));

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const { port } = server.address() as AddressInfo;
  const origin = `http://127.0.0.1:${port}`;
  const sharedPool = withSharedPool
    ? new Pool(origin, { connections: 1 })
    : undefined;
  // The default adaptive limit starts at 10; pinning it at the pool ceiling
  // lets every connection the pool owns carry a response at once (#2242).
  const client = new DownstreamHttpClient(
    origin,
    sharedPool,
    {},
    withSharedPool
      ? undefined
      : {
          initialLimit: MAX_CONCURRENT_REQUESTS_PER_ORIGIN,
          minLimit: MAX_CONCURRENT_REQUESTS_PER_ORIGIN,
          maxLimit: MAX_CONCURRENT_REQUESTS_PER_ORIGIN,
          queueSize: 1,
          smoothing: 0.2,
          rttTolerance: 1.25,
          longWindow: 600,
        },
  );

  return {
    client,
    maxInFlight: (): number => maxInFlight,
    resetPause(): void {
      pausedSent = deferred();
      pausedRelease = deferred();
    },
    pausedSent: (): Promise<void> => pausedSent.promise,
    releasePaused(): void {
      pausedRelease.resolve();
    },
    concurrentPaused: (): Promise<void> => concurrentPaused.promise,
    releaseConcurrent(): void {
      concurrentRelease.resolve();
    },
    overCancelled: (): Promise<void> => overCancelled.promise,
    async close(): Promise<void> {
      await client.close();
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function get(
  client: DownstreamHttpClient,
  path: string,
  maxResponseBytes: number = LIMIT,
  organizationId?: string,
) {
  return client.request(
    { method: 'GET', path },
    {
      requestId: 'req_fragmented',
      deadlineMs: 30_000,
      signal: AbortSignal.timeout(30_000),
      maxResponseBytes,
      ...(organizationId === undefined ? {} : { organizationId }),
    },
  );
}

async function rejection(promise: Promise<unknown>): Promise<AppError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof AppError) return error;
    throw error;
  }
  throw new Error('expected the request to be rejected');
}

describe('DownstreamHttpClient fragmented response bodies (#2242)', () => {
  let stub: Awaited<ReturnType<typeof startStub>>;

  beforeEach(async () => {
    stub = await startStub(true);
  });

  afterEach(async () => {
    await stub.close();
  });

  it('parses a one-byte-fragmented body to the same value as the coalesced body', async () => {
    const coalesced = await get(stub.client, '/coalesced');
    const fragmented = await get(stub.client, '/fragmented');

    expect(fragmented.status).toBe(200);
    expect(fragmented.body).toEqual(coalesced.body);
    expect(fragmented.body).toEqual(JSON.parse(jsonOfSize(LIMIT)));
  }, 30_000);

  it('retains no per-chunk overhead while a fragmented body is in flight', async () => {
    // Same pool and transport for both samples; only the chunking differs.
    await get(stub.client, '/coalesced');

    const retainedWhilePaused = async (
      path: string,
      maxResponseBytes: number,
    ): Promise<number> => {
      stub.resetPause();
      const before = heapAfterGc();
      const request = get(stub.client, path, maxResponseBytes);
      try {
        await stub.pausedSent();
        // real-timer-ok: the client must drain loopback socket buffers before the heap sample is meaningful
        await new Promise((resolve) => setTimeout(resolve, 100));
        forceGc();
        forceGc();
        return process.memoryUsage().heapUsed - before;
      } finally {
        stub.releasePaused();
        await request;
      }
    };

    const coalescedRetained = await retainedWhilePaused(
      '/coalesced-paused',
      LIMIT,
    );
    const fragmentedRetained = await retainedWhilePaused(
      '/fragmented-paused',
      LIMIT,
    );

    expect(fragmentedRetained).toBeLessThan(RETAINED_CEILING_BYTES);
    // A negative coalesced sample is baseline garbage the forced collection
    // freed between samples, not negative retention; floor it at zero so
    // the slack is measured against retention, not against that noise.
    expect(fragmentedRetained).toBeLessThanOrEqual(
      Math.max(0, coalescedRetained) + FRAGMENT_OVERHEAD_SLACK_BYTES,
    );

    // The same comparison at Writing's configured 256 KiB limit, paused
    // halfway through a one-byte-fragmented body.
    const coalescedAtLimit = await retainedWhilePaused(
      '/coalesced-paused-at-limit',
      WRITING_LIMIT,
    );
    const fragmentedAtLimit = await retainedWhilePaused(
      '/fragmented-paused-at-limit',
      WRITING_LIMIT,
    );

    expect(fragmentedAtLimit).toBeLessThan(AT_LIMIT_CEILING_BYTES);
    expect(fragmentedAtLimit).toBeLessThanOrEqual(
      Math.max(0, coalescedAtLimit) + AT_LIMIT_SLACK_BYTES,
    );
  }, 60_000);

  it('rejects a fragmented oversized body as a contract violation and serves the next request on the same pool', async () => {
    const error = await rejection(get(stub.client, '/fragmented-over', 1024));

    expect(error).toMatchObject({
      code: 'AI_SERVICE_CONTRACT_VIOLATION',
      retryable: false,
    });
    expect(error.diagnostic).toBe('response body exceeds the 1024 byte limit');
    await stub.overCancelled();
    await expect(get(stub.client, '/ok')).resolves.toMatchObject({
      status: 200,
      body: { ok: true },
    });
  }, 30_000);
});

describe('DownstreamHttpClient fragmented bodies at the per-origin ceiling (#2242)', () => {
  it('carries a fragmented response on every pool connection at once without per-chunk retention', async () => {
    const concurrentStub = await startStub(false);
    try {
      // Warm the pool once so connection setup is not part of the sample.
      await get(concurrentStub.client, '/ok');
      const before = heapAfterGc();
      // One Organization per request: Dispatch Fair Share rightly refuses
      // a single Organization the whole origin, so distinct Organizations
      // are what fill every pool connection at once.
      const pending = Promise.all(
        Array.from(
          { length: MAX_CONCURRENT_REQUESTS_PER_ORIGIN },
          (_unused, index) =>
            get(
              concurrentStub.client,
              '/concurrent',
              LIMIT,
              `org-fragmented-${index}`,
            ),
        ),
      );
      let retained = 0;
      try {
        await concurrentStub.concurrentPaused();
        // real-timer-ok: the client must drain loopback socket buffers before the heap sample is meaningful
        await new Promise((resolve) => setTimeout(resolve, 100));
        forceGc();
        forceGc();
        retained = process.memoryUsage().heapUsed - before;
      } finally {
        concurrentStub.releaseConcurrent();
      }
      const responses = await pending;

      expect(retained).toBeLessThan(CONCURRENT_RETAINED_CEILING_BYTES);
      expect(concurrentStub.maxInFlight()).toBe(
        MAX_CONCURRENT_REQUESTS_PER_ORIGIN,
      );
      for (const response of responses) {
        expect(response.status).toBe(200);
        expect(response.body).toEqual(
          JSON.parse(jsonOfSize(CONCURRENT_BODY_BYTES)),
        );
      }
    } finally {
      await concurrentStub.close();
    }
  }, 60_000);
});
