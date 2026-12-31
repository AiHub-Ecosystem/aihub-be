import { request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Response as UpstreamResponse } from 'undici/index.js';

import {
  ContentProxyAuthHarness,
  KEYS,
} from '../../../../test/support/content-proxy/content-proxy-authentication.http.spec-support';

const ROUTE = '/v2/ielts/writing/task1/templates';

describe('Content proxy cancellation over HTTP', () => {
  const harness = new ContentProxyAuthHarness();
  let origin: string;

  beforeAll(async () => {
    await harness.init('127.0.0.1');
    await harness.production.app.listen({ port: 0, host: '127.0.0.1' });
    const address = harness.production.app
      .getHttpAdapter()
      .getInstance()
      .server.address() as AddressInfo;
    origin = `http://127.0.0.1:${address.port}${ROUTE}`;
  });

  afterAll(async () => harness.close());
  beforeEach(() => harness.reset());

  function request(
    signal?: AbortSignal,
  ): Promise<{ status: number; body: string }> {
    return new Promise((resolve) => {
      const req = httpRequest(
        origin,
        {
          headers: { host: 'api.aihub.test', 'x-api-key': KEYS.writing },
        },
        (res) => {
          let body = '';
          res.setEncoding('utf8');
          res.on('data', (chunk: string) => {
            body += chunk;
          });
          res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
        },
      );
      req.on('error', () => resolve({ status: 0, body: '' }));
      signal?.addEventListener('abort', () => req.destroy(), { once: true });
      req.end();
    });
  }

  it('cancels the upstream fetch when the caller disconnects before upstream headers', async () => {
    harness.production.setUpstreamResponse(
      (signal) =>
        new Promise<UpstreamResponse>((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason), {
            once: true,
          });
        }),
    );
    const caller = new AbortController();
    const pending = request(caller.signal).catch((error: unknown) => error);
    await waitFor(() => harness.production.state.upstreamSignal !== undefined);
    caller.abort();
    await pending;
    await waitFor(
      () => harness.production.state.upstreamSignal?.aborted === true,
    );
    expect(harness.production.state.upstreamSignal?.aborted).toBe(true);
  });

  it('cancels the upstream response body when the caller disconnects while it arrives', async () => {
    let bodyStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      bodyStarted = resolve;
    });
    let cancels = 0;
    harness.production.setUpstreamResponse(
      () =>
        new UpstreamResponse(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new TextEncoder().encode('{'));
              bodyStarted();
            },
            cancel() {
              cancels += 1;
            },
          }),
        ),
    );
    const caller = new AbortController();
    const pending = request(caller.signal).catch((error: unknown) => error);
    await started;
    caller.abort();
    await pending;
    await waitFor(
      () => harness.production.state.upstreamSignal?.aborted === true,
    );
    expect(harness.production.state.upstreamSignal?.aborted).toBe(true);
    expect(cancels).toBe(1);
  });

  it('returns normal content and preserves the independent ten-second timeout envelope', async () => {
    const success = await request();
    expect(success.status).toBe(200);

    harness.production.reset();
    harness.production.setUpstreamResponse(
      (signal) =>
        new Promise<UpstreamResponse>((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason), {
            once: true,
          });
        }),
    );
    const timeout = await request();
    expect(timeout.status).toBe(504);
    expect(timeout.body).toContain('AI_SERVICE_TIMEOUT');
  }, 15_000);
});

async function waitFor(check: () => boolean): Promise<void> {
  const deadline = Date.now() + 2_000;
  while (!check()) {
    if (Date.now() >= deadline)
      throw new Error('Timed out waiting for upstream request');
    // real-timer-ok: poll for the real socket lifecycle abort.
    await new Promise<void>((resolve) => setTimeout(resolve, 5));
  }
}
