import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { MockAgent } from 'undici/index.js';

import type { AppError } from '@/common/errors/app-error';
import { getMetrics } from '@/common/observability/metrics/metrics';
import { SheddingGovernorScheduler } from '@/modules/gateway/infrastructure/shedding-governor.scheduler';
import { SheddingLevelStore } from '@/modules/gateway/infrastructure/shedding-level.store';
import {
  DownstreamHttpClient,
  MAX_CONCURRENT_REQUESTS_PER_ORIGIN,
  isDefinitelyNotDispatched,
  isRetryablePreSendConnectionFailure,
} from './downstream-http.client';
import { GRADIENT2_DEFAULT_CONFIG } from './gradient2-concurrency-limiter';
import { resolvePathParameters } from './http-operation-dispatcher';

describe('DownstreamHttpClient', () => {
  let mockAgent: MockAgent;

  beforeEach(() => {
    mockAgent = new MockAgent();
    mockAgent.disableNetConnect();
  });

  afterEach(async () => {
    await mockAgent.close();
  });

  it('uses the trusted base URL, bearer token, request metadata, and JSON body', async () => {
    const responseBody = { data: { data: { overall_band: 6 } } };
    const mock = mockAgent.get('https://ai-writing.test');
    mock
      .intercept({
        method: 'POST',
        path: '/grading-feedback-task1',
        body: JSON.stringify({ topic: 'Bar Chart', essay: 'An essay.' }),
        headers: {
          authorization: 'Bearer writing-token',
          'x-request-id': 'req_01J8QK3M7XW2P5NRTVA9BCDEFG',
          'x-request-deadline': '9873',
        },
      })
      .reply(200, responseBody);

    const client = new DownstreamHttpClient(
      'https://ai-writing.test',
      mockAgent,
    );
    const response = await client.request(
      {
        method: 'POST',
        path: '/grading-feedback-task1',
        body: { topic: 'Bar Chart', essay: 'An essay.' },
        contentType: 'application/json',
      },
      {
        authorization: 'Bearer writing-token',
        requestId: 'req_01J8QK3M7XW2P5NRTVA9BCDEFG',
        deadlineMs: 9873,
        signal: AbortSignal.timeout(1_000),
      },
    );

    expect(response.status).toBe(200);
    expect(response.body).toEqual(responseBody);
  });

  it('maps a connect timeout to 503 and marks it as a safe pre-send retry', async () => {
    const connectTimeout = Object.assign(new Error('connect timeout'), {
      code: 'UND_ERR_CONNECT_TIMEOUT',
    });
    mockAgent
      .get('https://ai-writing.test')
      .intercept({ method: 'POST', path: '/grade' })
      .replyWithError(connectTimeout);
    const client = new DownstreamHttpClient(
      'https://ai-writing.test',
      mockAgent,
    );

    const error = await client
      .request(
        { method: 'POST', path: '/grade', body: {} },
        {
          requestId: 'req_connect_timeout',
          deadlineMs: 1_000,
          signal: AbortSignal.timeout(1_000),
        },
      )
      .catch((failure: unknown) => failure);

    expect(error).toMatchObject({
      code: 'AI_SERVICE_UNAVAILABLE',
      httpStatus: 503,
    });
    expect(isDefinitelyNotDispatched(error)).toBe(true);
    expect(isRetryablePreSendConnectionFailure(error)).toBe(true);
  });

  it('forwards trusted identity headers beside configured credentials', async () => {
    const responseBody = { ok: true };
    mockAgent
      .get('https://ai-speaking.test')
      .intercept({
        method: 'POST',
        path: '/api/v1/speaking/grading-json',
        body: JSON.stringify({ user_id: 'student-1' }),
        headers: {
          'x-aihub-organization-id': 'org_from_context',
          'x-aihub-user-id': 'student-1',
          'x-aihub-user-identity-mode': 'declared_id',
          'x-request-id': 'req_speaking_identity',
          'x-request-deadline': '5000',
        },
      })
      .reply(200, responseBody);

    const client = new DownstreamHttpClient(
      { 'ai-speaking': 'https://ai-speaking.test' },
      mockAgent,
      { 'ai-speaking': { 'x-secret-key': 'configured-secret' } },
    );
    const response = await client.request(
      {
        method: 'POST',
        path: '/api/v1/speaking/grading-json',
        headers: {
          'x-aihub-organization-id': 'org_from_context',
          'x-aihub-user-id': 'student-1',
          'x-aihub-user-identity-mode': 'declared_id',
        },
        body: { user_id: 'student-1' },
      },
      {
        downstream: 'ai-speaking',
        requestId: 'req_speaking_identity',
        deadlineMs: 5000,
        signal: AbortSignal.timeout(1000),
      },
    );

    expect(response.status).toBe(200);
    expect(response.body).toEqual(responseBody);
  });

  it('keeps the configured credential when an adapter supplies a header with its name', async () => {
    const responseBody = { ok: true };
    const client = new DownstreamHttpClient(
      { 'ai-speaking': 'https://ai-speaking.test' },
      mockAgent,
      { 'ai-speaking': { 'x-secret-key': 'configured-secret' } },
    );

    mockAgent
      .get('https://ai-speaking.test')
      .intercept({
        method: 'POST',
        path: '/api/v1/speaking/grading-json',
        body: JSON.stringify({ user_id: 'student-1' }),
        headers: {
          'x-secret-key': 'configured-secret',
          'x-request-id': 'req_credential_precedence',
          'x-request-deadline': '5000',
        },
      })
      .reply(200, responseBody);

    await expect(
      client.request(
        {
          method: 'POST',
          path: '/api/v1/speaking/grading-json',
          // The adapter is not trusted with the per-service credential: this
          // value must not reach the wire (#1866).
          headers: {
            'x-secret-key': 'adapter-supplied-secret',
          } as never,
          body: { user_id: 'student-1' },
        },
        {
          downstream: 'ai-speaking',
          requestId: 'req_credential_precedence',
          deadlineMs: 5000,
          signal: AbortSignal.timeout(1000),
        },
      ),
    ).resolves.toMatchObject({ status: 200 });
  });
  it('sends a bodyless retrieval to its templated path with trusted identity', async () => {
    const path = resolvePathParameters(
      '/api/v2/speaking/responses/{response_id}',
      { response_id: 'opaque/id' },
    );
    mockAgent
      .get('https://ai-speaking.test')
      .intercept({
        method: 'GET',
        path: '/api/v2/speaking/responses/opaque%2Fid',
        headers: {
          'x-aihub-organization-id': 'org_from_context',
          'x-aihub-user-id': 'student-1',
          'x-aihub-user-identity-mode': 'declared_id',
          'x-request-id': 'req_speaking_retrieval',
          'x-request-deadline': '5000',
        },
      })
      .reply(200, { result: true });

    const client = new DownstreamHttpClient(
      { 'ai-speaking': 'https://ai-speaking.test' },
      mockAgent,
    );
    const response = await client.request(
      {
        method: 'GET',
        path,
        headers: {
          'x-aihub-organization-id': 'org_from_context',
          'x-aihub-user-id': 'student-1',
          'x-aihub-user-identity-mode': 'declared_id',
        },
      },
      {
        downstream: 'ai-speaking',
        requestId: 'req_speaking_retrieval',
        deadlineMs: 5000,
        signal: AbortSignal.timeout(1000),
      },
    );

    expect(path).toBe('/api/v2/speaking/responses/opaque%2Fid');
    expect(response).toMatchObject({ status: 200, body: { result: true } });
  });

  it('rejects an absolute or protocol-relative adapter path', async () => {
    const client = new DownstreamHttpClient(
      'https://ai-writing.test',
      mockAgent,
    );

    await expect(
      client.request(
        { method: 'POST', path: '//evil.test/steal', body: {} },
        {
          authorization: 'Bearer writing-token',
          requestId: 'req_01J8QK3M7XW2P5NRTVA9BCDEFG',
          deadlineMs: 1000,
          signal: AbortSignal.timeout(1000),
        },
      ),
    ).rejects.toMatchObject({
      code: 'INTERNAL_ERROR',
      httpStatus: 500,
    } satisfies Partial<AppError>);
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
});

describe('DownstreamHttpClient AI Service Dispatch Fair Share', () => {
  interface HeldServer {
    readonly origin: string;
    readonly arrivals: string[];
    answerNext(): void;
    /** Resolves once `count` requests have reached the server. */
    arrived(count: number): Promise<void>;
    stop(): Promise<void>;
  }

  /** A server that answers only when told, recording which caller arrived. */
  async function heldServer(): Promise<HeldServer> {
    const arrivals: string[] = [];
    const held: import('node:http').ServerResponse[] = [];
    const waiters: (() => void)[] = [];
    const server = createServer((request, response) => {
      arrivals.push(
        new URL(request.url ?? '/', 'http://x').searchParams.get('who') ?? '',
      );
      held.push(response);
      waiters.splice(0).forEach((wake) => wake());
    });
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    return {
      origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      arrivals,
      answerNext() {
        const response = held.shift();
        response?.writeHead(200, { 'content-type': 'application/json' });
        response?.end('{}');
      },
      async arrived(count) {
        while (arrivals.length < count) {
          await new Promise<void>((wake) => waiters.push(wake));
        }
      },
      async stop() {
        server.closeAllConnections();
        await new Promise<void>((resolve, reject) =>
          server.close((error) => (error ? reject(error) : resolve())),
        );
      },
    };
  }

  function arrived(server: HeldServer, count: number): Promise<void> {
    return server.arrived(count);
  }

  /** Only elapsed time shows that no further request was admitted. */
  function quietPeriod(): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, 20)); // real-timer-ok: a request that was not admitted leaves no event to await
  }

  function send(
    client: DownstreamHttpClient,
    who: string,
    organizationId: string | undefined,
    deadlineMs = 30_000,
    signal: AbortSignal = AbortSignal.timeout(30_000),
  ) {
    const sent = client.request(
      { method: 'POST', path: `/grade?who=${who}`, body: {} },
      {
        requestId: `req_${who}`,
        deadlineMs,
        signal,
        ...(organizationId === undefined ? {} : { organizationId }),
        environment: 'production',
      },
    );
    // Refusals settle before a test awaits them; they are asserted, not lost.
    sent.catch(() => undefined);
    return sent;
  }

  it('dispatches another Organization at once while one Organization bursts', async () => {
    const server = await heldServer();
    const client = new DownstreamHttpClient(server.origin);
    const burst = Array.from({ length: 100 }, (_, index) =>
      send(client, `A${index}`, 'org_a'),
    );
    const settled = Promise.allSettled(burst);
    try {
      // The initial adaptive limit is 10, so one Organization holds at most 8.
      await arrived(server, 8);
      burst.push(send(client, 'B', 'org_b'));
      await arrived(server, 9);
      expect(
        server.arrivals.slice(0, 8).every((who) => who.startsWith('A')),
      ).toBe(true);
      expect(server.arrivals[8]).toBe('B');
    } finally {
      await server.stop();
      await Promise.allSettled(burst);
      await settled;
      await client.close();
    }
  });

  it("serves a waiting Organization before a bursting Organization's backlog", async () => {
    const server = await heldServer();
    const client = new DownstreamHttpClient(server.origin);
    const pending = Array.from({ length: 20 }, (_, index) =>
      send(client, `A${index}`, 'org_a'),
    );
    try {
      await arrived(server, 8);
      pending.push(send(client, 'C0', 'org_c'), send(client, 'C1', 'org_c'));
      await arrived(server, 10);
      // The origin is full: B waits behind A's queued backlog.
      pending.push(send(client, 'B', 'org_b'));
      // real-timer-ok: only elapsed time shows no further request was admitted
      await quietPeriod();
      expect(server.arrivals).toHaveLength(10);

      server.answerNext();
      await arrived(server, 11);
      expect(server.arrivals[10]).toBe('B');
    } finally {
      await server.stop();
      await Promise.allSettled(pending);
      await client.close();
    }
  });

  async function settle(promise: Promise<unknown>): Promise<unknown> {
    return promise.then(
      () => undefined,
      (error: unknown) => error,
    );
  }

  it.each([
    [20, 17],
    [10, 8],
    [2, 1],
  ])(
    'caps one Organization at an adaptive limit of %i to %i slots',
    async (limit, ceiling) => {
      const server = await heldServer();
      const client = new DownstreamHttpClient(
        server.origin,
        undefined,
        {},
        {
          ...GRADIENT2_DEFAULT_CONFIG,
          initialLimit: limit,
          minLimit: limit,
          maxLimit: limit,
        },
      );
      const pending = Array.from({ length: 30 }, (_, index) =>
        send(client, `A${index}`, 'org_a'),
      );
      try {
        await arrived(server, ceiling);
        // real-timer-ok: only elapsed time shows no further request was admitted
        await quietPeriod();
        expect(server.arrivals).toHaveLength(ceiling);
      } finally {
        await server.stop();
        await Promise.allSettled(pending);
        await client.close();
      }
    },
  );

  it('refuses a full Organization queue with 429 without affecting another Organization', async () => {
    const server = await heldServer();
    const client = new DownstreamHttpClient(server.origin);
    // Eight hold slots and ten wait; the nineteenth finds its queue full.
    const pending = Array.from({ length: 18 }, (_, index) =>
      send(client, `A${index}`, 'org_a'),
    );
    try {
      await arrived(server, 8);
      const refused = await settle(send(client, 'A18', 'org_a'));
      expect(refused).toMatchObject({
        code: 'CONCURRENCY_LIMIT',
        httpStatus: 429,
        retryable: true,
        diagnostic: 'dispatch:fair_share_exceeded',
      } satisfies Partial<AppError>);
      expect((refused as AppError).retryAfterMs).toBeGreaterThanOrEqual(500);
      expect(isDefinitelyNotDispatched(refused)).toBe(true);

      pending.push(send(client, 'B', 'org_b'));
      await arrived(server, 9);
      expect(server.arrivals[8]).toBe('B');
    } finally {
      await server.stop();
      await Promise.allSettled(pending);
      await client.close();
    }
  });

  it('ends a wait at the dispatch deadline, as 429 at the ceiling and 503 below it', async () => {
    const server = await heldServer();
    const client = new DownstreamHttpClient(server.origin);
    const pending = [
      ...Array.from({ length: 8 }, (_, index) =>
        send(client, `A${index}`, 'org_a'),
      ),
      send(client, 'C0', 'org_c'),
      send(client, 'C1', 'org_c'),
    ];
    try {
      await arrived(server, 10);
      const overShare = await settle(send(client, 'A8', 'org_a', 30));
      expect(overShare).toMatchObject({
        code: 'CONCURRENCY_LIMIT',
        diagnostic: 'dispatch:fair_share_exceeded',
      });
      const saturated = await settle(send(client, 'B', 'org_b', 30));
      expect(saturated).toMatchObject({
        code: 'AI_SERVICE_UNAVAILABLE',
        httpStatus: 503,
        diagnostic: 'ai_service:bulkhead_exhausted',
      });
      expect(isDefinitelyNotDispatched(saturated)).toBe(true);
      expect(server.arrivals).toHaveLength(10);
    } finally {
      await server.stop();
      await Promise.allSettled(pending);
      await client.close();
    }
  });

  it('ends a wait after 2 s when the dispatch deadline is longer', async () => {
    const server = await heldServer();
    const client = new DownstreamHttpClient(server.origin);
    const pending = Array.from({ length: 10 }, (_, index) =>
      send(client, `X${index}`, `org_${index}`),
    );
    try {
      await arrived(server, 10);
      const startedAt = performance.now();
      const refused = await settle(send(client, 'B', 'org_b'));
      const waitedMs = performance.now() - startedAt;
      expect(refused).toMatchObject({ code: 'AI_SERVICE_UNAVAILABLE' });
      expect(waitedMs).toBeGreaterThanOrEqual(1_950);
      expect(waitedMs).toBeLessThan(3_000);
    } finally {
      await server.stop();
      await Promise.allSettled(pending);
      await client.close();
    }
  });

  it('lets the adaptive limit recover while one Organization is held to its share', async () => {
    const server = createServer((_request, response) => {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end('{}');
    });
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    // The origin sits at the adaptive minimum, where the share allows one slot.
    // A huge RTT tolerance pins the gradient at 1, so only the treatment of
    // queued demand decides whether the limit grows, not machine latency.
    const client = new DownstreamHttpClient(
      origin,
      undefined,
      {},
      {
        ...GRADIENT2_DEFAULT_CONFIG,
        initialLimit: 2,
        rttTolerance: 1_000,
      },
    );
    try {
      for (let round = 0; round < 40; round += 1) {
        await Promise.allSettled(
          Array.from({ length: 6 }, (_, index) =>
            send(client, `A${round}_${index}`, 'org_a'),
          ),
        );
      }
      // A healthy provider with queued demand must earn capacity back.
      expect(client.concurrencySnapshot()[0]?.limit).toBeGreaterThan(2);
    } finally {
      server.closeAllConnections();
      await client.close();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    }
  });

  it('removes an aborted waiter from its queue', async () => {
    const server = await heldServer();
    const client = new DownstreamHttpClient(server.origin);
    const pending = Array.from({ length: 8 }, (_, index) =>
      send(client, `A${index}`, 'org_a'),
    );
    try {
      await arrived(server, 8);
      const caller = new AbortController();
      const abandoned = send(client, 'A8', 'org_a', 30_000, caller.signal);
      pending.push(send(client, 'A9', 'org_a'));
      caller.abort();
      // An abort ends the wait as its bound would: A sits at its ceiling.
      const error = await settle(abandoned);
      expect(error).toMatchObject({
        code: 'CONCURRENCY_LIMIT',
        diagnostic: 'dispatch:fair_share_exceeded',
      });
      expect(isDefinitelyNotDispatched(error)).toBe(true);

      server.answerNext();
      await arrived(server, 9);
      expect(server.arrivals[8]).toBe('A9');
    } finally {
      await server.stop();
      await Promise.allSettled(pending);
      await client.close();
    }
  });

  it('counts every dispatch without an Organization in one shared bucket', async () => {
    const server = await heldServer();
    const client = new DownstreamHttpClient(server.origin);
    const pending = Array.from({ length: 10 }, (_, index) =>
      send(client, `trial${index}`, undefined),
    );
    try {
      await arrived(server, 8);
      // real-timer-ok: only elapsed time shows no further request was admitted
      await quietPeriod();
      expect(server.arrivals).toHaveLength(8);
    } finally {
      await server.stop();
      await Promise.allSettled(pending);
      await client.close();
    }
  });

  it('preserves fair share and avoids shedding while one Organization drains across a limit reduction', async () => {
    const server = await heldServer();
    const client = new DownstreamHttpClient(
      server.origin,
      undefined,
      {},
      {
        ...GRADIENT2_DEFAULT_CONFIG,
        initialLimit: MAX_CONCURRENT_REQUESTS_PER_ORIGIN,
        minLimit: 2,
        maxLimit: MAX_CONCURRENT_REQUESTS_PER_ORIGIN,
        // Any non-zero completion sample hits the 0.5 gradient floor so two
        // completions predictably step the adaptive limit from 20 to 16.
        rttTolerance: 0.001,
      },
    );
    const level = new SheddingLevelStore(undefined, {
      warn: () => undefined,
      log: () => undefined,
    });
    const scheduler = new SheddingGovernorScheduler(
      () => client.concurrencySnapshot(),
      level,
      () => 0,
    );
    const pending: Promise<unknown>[] = [];
    try {
      // Complete 10 low-load warmup samples so the adaptive baseline is seeded.
      for (let i = 0; i < 10; i += 1) {
        const warmup = send(client, `W${i}`, 'org_warmup');
        await arrived(server, i + 1);
        server.answerNext();
        await warmup;
      }

      // Organization A fills its full ceiling at limit 20 (17 slots).
      for (let i = 0; i < 17; i += 1) {
        pending.push(send(client, `A${i}`, 'org_a'));
      }
      await arrived(server, 27);

      // Two completions drop the adaptive target from 20 -> 18.2 -> 16.58 (16),
      // leaving 15 of A's dispatches draining (93.75% of 16, above ceiling 14).
      server.answerNext();
      server.answerNext();
      await Promise.allSettled(pending.slice(0, 2));

      expect(client.concurrencySnapshot()[0]).toMatchObject({
        limit: 16,
        inFlight: 15,
        sheddingLimit: 17,
      });
      expect(await getMetrics()).toContain(
        `aihub_downstream_concurrency_limit{origin="${server.origin}"} 16`,
      );

      scheduler.runPass();
      expect(level.current()).toBe(0);

      // Organization A is above its lowered ceiling (15 >= 14), so its own next
      // dispatch cannot take the remaining 16th slot.
      const overCeiling = await settle(send(client, 'A_extra', 'org_a', 20));
      expect(overCeiling).toMatchObject({
        code: 'CONCURRENCY_LIMIT',
        diagnostic: 'dispatch:fair_share_exceeded',
      });

      // Organization B can still use the remaining 16th slot without shedding.
      pending.push(send(client, 'B0', 'org_b'));
      await arrived(server, 28);
      expect(server.arrivals[27]).toBe('B0');

      // With two Organizations holding 16/16 slots, real saturation sheds.
      expect(client.concurrencySnapshot()[0]).toMatchObject({
        limit: 16,
        inFlight: 16,
        sheddingLimit: 16,
      });
      scheduler.runPass();
      expect(level.current()).toBe(1);

      // Even if a slow completion reduces the target again (15), two
      // Organizations keep sheddingLimit at the adaptive target (15/15).
      server.answerNext();
      await Promise.allSettled(pending.slice(2, 3));
      expect(client.concurrencySnapshot()[0]).toMatchObject({
        limit: 15,
        inFlight: 15,
        sheddingLimit: 15,
      });
      scheduler.runPass();
      expect(level.current()).toBe(1);
    } finally {
      await server.stop();
      await Promise.allSettled(pending);
      await client.close();
    }
  });

  it('preserves the hard origin ceiling even when adaptive config allows more', async () => {
    const server = await heldServer();
    const client = new DownstreamHttpClient(
      server.origin,
      undefined,
      {},
      {
        ...GRADIENT2_DEFAULT_CONFIG,
        initialLimit: 25,
        minLimit: 2,
        maxLimit: 25,
      },
    );
    // Two Organizations together stay below each Organization's ceiling of 22
    // at adaptive limit 25, so only MAX_CONCURRENT_REQUESTS_PER_ORIGIN (20) caps them.
    const pending = Array.from({ length: 22 }, (_, index) =>
      send(client, `H${index}`, index < 11 ? 'org_a' : 'org_b'),
    );
    try {
      await arrived(server, MAX_CONCURRENT_REQUESTS_PER_ORIGIN);
      // real-timer-ok: only elapsed time shows no further request was admitted
      await quietPeriod();
      expect(server.arrivals).toHaveLength(MAX_CONCURRENT_REQUESTS_PER_ORIGIN);
    } finally {
      await server.stop();
      await Promise.allSettled(pending);
      await client.close();
    }
  });

  it('recovers capacity at limit 2 when waiters expire before a slower healthy completion', async () => {
    const server = await heldServer();
    const client = new DownstreamHttpClient(
      server.origin,
      undefined,
      {},
      {
        ...GRADIENT2_DEFAULT_CONFIG,
        initialLimit: 2,
        rttTolerance: 1_000_000,
      },
    );
    const pending: Promise<unknown>[] = [];
    try {
      // Round 0 moves internal estimate from 2.0 to 2.2 (floor still 2).
      // Rounds 1..4 start strictly between 2 and 3, where 1 in-flight < 2.2 / 2
      // would skip growth unless the expired waiter left demand evidence.
      for (let round = 0; round < 5; round += 1) {
        const active = send(client, `A${round}`, 'org_a');
        pending.push(active);
        await arrived(server, round + 1);

        const expired = await settle(send(client, `W${round}`, 'org_a', 20));
        expect(expired).toMatchObject({
          code: 'CONCURRENCY_LIMIT',
          diagnostic: 'dispatch:fair_share_exceeded',
        });

        server.answerNext();
        await active;
      }

      expect(client.concurrencySnapshot()[0]?.limit).toBeGreaterThan(2);
    } finally {
      await server.stop();
      await Promise.allSettled(pending);
      await client.close();
    }
  });

  it('does not inflate capacity from aborted waiters, queue-full refusals, or a later idle origin', async () => {
    const server = await heldServer();
    const client = new DownstreamHttpClient(
      server.origin,
      undefined,
      {},
      {
        ...GRADIENT2_DEFAULT_CONFIG,
        initialLimit: 2,
        rttTolerance: 1_000_000,
      },
    );
    const pending: Promise<unknown>[] = [];
    try {
      // One expired-waiter episode lifts the internal estimate to 2.2 (limit 2).
      const seeded = send(client, 'seed', 'org_a');
      pending.push(seeded);
      await arrived(server, 1);
      await settle(send(client, 'seed_wait', 'org_a', 20));
      server.answerNext();
      await seeded;

      // Queue-full refusals (before queue entry) + aborted waiters must not grow limit.
      const queueFullActive = send(client, 'qf_active', 'org_a');
      pending.push(queueFullActive);
      await arrived(server, 2);
      const controllers = Array.from(
        { length: 10 },
        () => new AbortController(),
      );
      const queued = controllers.map((controller, index) =>
        send(client, `qf_wait_${index}`, 'org_a', 30_000, controller.signal),
      );
      const queueFullRefusal = await settle(
        send(client, 'qf_overflow', 'org_a'),
      );
      expect(queueFullRefusal).toMatchObject({
        code: 'CONCURRENCY_LIMIT',
        diagnostic: 'dispatch:fair_share_exceeded',
      });
      for (const controller of controllers) {
        controller.abort();
      }
      await Promise.allSettled(queued);
      server.answerNext();
      await queueFullActive;

      // Subsequent aborted waiters and lone idle requests must not push limit to 3.
      for (let round = 1; round <= 10; round += 1) {
        const active = send(client, `A${round}`, 'org_a');
        pending.push(active);
        await arrived(server, round + 2);
        if (round % 2 === 1) {
          const caller = new AbortController();
          const aborted = send(
            client,
            `abort_${round}`,
            'org_a',
            30_000,
            caller.signal,
          );
          caller.abort();
          await settle(aborted);
        }
        server.answerNext();
        await active;
      }

      expect(client.concurrencySnapshot()[0]?.limit).toBe(2);
    } finally {
      await server.stop();
      await Promise.allSettled(pending);
      await client.close();
    }
  });

  it('reports queue depth and wait time by origin and Environment', async () => {
    const server = await heldServer();
    const client = new DownstreamHttpClient(server.origin);
    const pending = Array.from({ length: 11 }, (_, index) =>
      send(client, `A${index}`, 'org_a'),
    );
    try {
      await arrived(server, 8);
      const labels = `origin="${server.origin}",environment="production"`;
      const payload = await getMetrics();
      expect(payload).toContain(`aihub_dispatch_fair_queue_depth{${labels}} 3`);
      expect(payload).toContain(
        `aihub_dispatch_fair_queue_wait_seconds_count{${labels}} 8`,
      );
    } finally {
      await server.stop();
      await Promise.allSettled(pending);
      await client.close();
    }
  });
});
