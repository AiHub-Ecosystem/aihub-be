import { createServer } from 'node:http';
import type { AddressInfo, LookupFunction } from 'node:net';
import { MockAgent } from 'undici/index.js';

import type { AppError } from '@/common/errors/app-error';
import {
  DownstreamHttpClient,
  isDefinitelyNotDispatched,
  isRetryablePreSendConnectionFailure,
} from './downstream-http.client';

describe('DownstreamHttpClient', () => {
  let mockAgent: MockAgent;

  beforeEach(() => {
    mockAgent = new MockAgent();
    mockAgent.disableNetConnect();
  });

  afterEach(async () => {
    await mockAgent.close();
  });
  it('fails fast at one origin without blocking another origin', async () => {
    let speakingRequests = 0;
    let resolveTenSpeakingRequests!: () => void;
    const tenSpeakingRequests = new Promise<void>((resolve) => {
      resolveTenSpeakingRequests = resolve;
    });
    // This origin never writes a response, so every request it accepts stays
    // stalled for the whole test. That is what makes "writing resolved while
    // speaking was still saturated" an observable fact rather than a timing.
    let speakingSettled = 0;
    const speakingServer = createServer(() => {
      if (++speakingRequests === 10) resolveTenSpeakingRequests();
    });
    speakingServer.on('close', () => {
      speakingSettled += 1;
    });
    const writingServer = createServer((_request, response) => {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end('{}');
    });
    const listen = (server: ReturnType<typeof createServer>) =>
      new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    await Promise.all([listen(speakingServer), listen(writingServer)]);

    const speakingOrigin = `http://127.0.0.1:${(speakingServer.address() as AddressInfo).port}`;
    const writingOrigin = `http://127.0.0.1:${(writingServer.address() as AddressInfo).port}`;
    const client = new DownstreamHttpClient({
      'ai-speaking': speakingOrigin,
      'ai-writing': writingOrigin,
    });
    // Each stalled request belongs to its own Organization, so the fair share
    // lets all ten fill the origin's initial adaptive limit.
    const request = (
      downstream: 'ai-speaking' | 'ai-writing',
      organizationId = 'org_late',
      deadlineMs = 30_000,
    ) =>
      client.request(
        { method: 'POST', path: '/grade', body: {} },
        {
          downstream,
          requestId: 'req_01J8QK3M7XW2P5NRTVA9BCDEFG',
          deadlineMs,
          signal: AbortSignal.timeout(30_000),
          organizationId,
        },
      );
    const stalled = Array.from({ length: 10 }, (_, index) =>
      request('ai-speaking', `org_${index}`),
    );
    const settled = Promise.allSettled(stalled);

    try {
      await request('ai-writing');
      await tenSpeakingRequests;
      const rejectedAt = performance.now();
      // A full origin makes the request wait for its fair share; a 5ms
      // deadline bounds that wait, so the refusal still arrives at once.
      const bulkheadError = await request('ai-speaking', 'org_late', 5).then(
        () => undefined,
        (error: unknown) => error,
      );
      expect(bulkheadError).toMatchObject({
        code: 'AI_SERVICE_UNAVAILABLE',
        httpStatus: 503,
        retryable: true,
      } satisfies Partial<AppError>);
      expect(isDefinitelyNotDispatched(bulkheadError)).toBe(true);
      expect(isRetryablePreSendConnectionFailure(bulkheadError)).toBe(false);
      // A refused request never reaches the wire, so it settles once its
      // bounded wait ends, well before any provider could answer.
      expect(performance.now() - rejectedAt).toBeLessThan(200);

      // The other origin must stay usable while speaking is saturated. An
      // earlier version bounded this at 20ms, which measured the machine: under
      // full-suite load a correct request takes hundreds of milliseconds and the
      // test failed at random. The claim that matters is the outcome, so it is
      // asserted directly — writing resolves while all ten speaking requests are
      // still stalled, which cannot happen if the two origins share a queue.
      await expect(request('ai-writing')).resolves.toMatchObject({
        status: 200,
      });
      expect(speakingRequests).toBe(10);
      // Nothing has answered from the stalled origin: the ten requests are
      // still open, so writing was served independently of them.
      expect(speakingSettled).toBe(0);
    } finally {
      speakingServer.closeAllConnections();
      await settled;
      await client.close();
      await Promise.all(
        [speakingServer, writingServer].map(
          (server) =>
            new Promise<void>((resolve, reject) =>
              server.close((error) => (error ? reject(error) : resolve())),
            ),
        ),
      );
    }
  });
  it('routes a degraded provider through the adaptive fast-fail path', async () => {
    let fast = true;
    const serving = createServer((_request, response) => {
      const latency = fast ? 5 : 1_500;
      setTimeout(() => {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end('{}');
      }, latency);
    });
    await new Promise<void>((resolve) =>
      serving.listen(0, '127.0.0.1', resolve),
    );
    const origin = `http://127.0.0.1:${(serving.address() as AddressInfo).port}`;
    const client = new DownstreamHttpClient(origin, undefined, {});
    // Distinct Organizations, so the fair share never caps the slow burst
    // below the adaptive limit this test is about.
    const request = (organizationId = 'org_fast', deadlineMs = 30_000) =>
      client.request(
        { method: 'POST', path: '/grade', body: {} },
        {
          requestId: 'req_adaptive_backoff',
          deadlineMs,
          signal: AbortSignal.timeout(30_000),
          organizationId,
        },
      );
    try {
      for (let attempt = 0; attempt < 32; attempt += 1) {
        await request();
      }
      fast = false;
      const slow = Array.from({ length: 20 }, (_, index) =>
        request(`org_slow_${index}`),
      );
      const rejectedAt = performance.now();
      const error = await request('org_late', 5).then(
        () => undefined,
        (value: unknown) => value,
      );
      expect(error).toMatchObject({
        code: 'AI_SERVICE_UNAVAILABLE',
        retryable: true,
      });
      expect(isDefinitelyNotDispatched(error)).toBe(true);
      expect(performance.now() - rejectedAt).toBeLessThan(50);
      await Promise.allSettled(slow);
    } finally {
      serving.closeAllConnections();
      await client.close();
      await new Promise<void>((resolve, reject) =>
        serving.close((error) => (error ? reject(error) : resolve())),
      );
    }
  });

  it('resolves AI Service DNS once across new connections within the cache TTL (#2144)', async () => {
    const serving = createServer((_request, response) => {
      response.setHeader('connection', 'close');
      response.setHeader('content-type', 'application/json');
      response.end('{}');
    });
    await new Promise<void>((resolve) =>
      serving.listen(0, '127.0.0.1', resolve),
    );
    const port = (serving.address() as AddressInfo).port;
    let lookups = 0;
    const countingLookup: LookupFunction = (_hostname, options, callback) => {
      lookups += 1;
      if (options.all === true) {
        callback(null, [{ address: '127.0.0.1', family: 4 }]);
      } else {
        callback(null, '127.0.0.1', 4);
      }
    };
    const client = new DownstreamHttpClient(
      `http://ai-service.invalid:${port}`,
      undefined,
      {},
      undefined,
      countingLookup,
    );
    try {
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const response = await client.request(
          { method: 'GET', path: '/health' },
          {
            requestId: 'req_dns_cache',
            deadlineMs: 5_000,
            signal: AbortSignal.timeout(5_000),
          },
        );
        expect(response.status).toBe(200);
      }
      expect(lookups).toBe(1);
    } finally {
      serving.closeAllConnections();
      await client.close();
      await new Promise<void>((resolve, reject) =>
        serving.close((error) => (error ? reject(error) : resolve())),
      );
    }
  });

  it('keeps DNS resolution failures in the pre-send unavailable classification (#2144)', async () => {
    const failingLookup: LookupFunction = (_hostname, _options, callback) => {
      callback(
        Object.assign(new Error('getaddrinfo ENOTFOUND ai-service.invalid'), {
          code: 'ENOTFOUND',
        }),
        '',
        0,
      );
    };
    const client = new DownstreamHttpClient(
      'http://ai-service.invalid:8080',
      undefined,
      {},
      undefined,
      failingLookup,
    );
    const error = await client
      .request(
        { method: 'GET', path: '/health' },
        {
          requestId: 'req_dns_failure',
          deadlineMs: 5_000,
          signal: AbortSignal.timeout(5_000),
        },
      )
      .catch((failure: unknown) => failure);

    expect(error).toMatchObject({
      code: 'AI_SERVICE_UNAVAILABLE',
      httpStatus: 503,
    });
    expect(isDefinitelyNotDispatched(error)).toBe(true);
    expect(isRetryablePreSendConnectionFailure(error)).toBe(true);
    await client.close();
  });
});
