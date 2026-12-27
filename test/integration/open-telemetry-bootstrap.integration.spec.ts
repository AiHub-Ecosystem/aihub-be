import { execFile } from 'node:child_process';
import { type Server, createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { resolve } from 'node:path';
import { HeadBucketCommand, S3Client } from '@aws-sdk/client-s3';
import { trace } from '@opentelemetry/api';
import { UndiciInstrumentation } from '@opentelemetry/instrumentation-undici';
import { NodeSDK } from '@opentelemetry/sdk-node';
import {
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from '@opentelemetry/sdk-trace';
import { Pool } from 'undici/index.js';

import { InboundTraceContextPropagator } from '@/common/observability/tracing/inbound-trace-context-propagator';
import { downstreamUrlAttributes } from '@/common/observability/tracing/span-sanitizers';
import { ResendEmailSender } from '@/modules/auth/email-delivery/infrastructure/resend/resend-email.sender';
import { DownstreamHttpClient } from '@/modules/gateway/dispatch/infrastructure/http/downstream-http.client';
import { TEST_RSA_2048_MODULUS } from '@/modules/identity/testing/jwks-key-provider.spec-support';
import { fetchRemoteJwks } from '@/modules/identity/user-assertions/infrastructure/jwks/jwks-remote-fetch';

interface Received {
  readonly path: string | undefined;
  readonly body: Buffer;
}

function listenForTraces(received: Received[]): Promise<Server> {
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      received.push({ path: request.url, body: Buffer.concat(chunks) });
      response.statusCode = 200;
      response.setHeader('content-type', 'application/json');
      response.end('{}');
    });
  });
  return new Promise((resolvePromise) => {
    server.listen(0, '127.0.0.1', () => resolvePromise(server));
  });
}

// The probe takes 1.3-1.9 s on an idle workstation, cold or warm. In a full
// local coverage run on a memory-starved machine it once ran past 20 s and was
// killed (#1637). The limit only has to tell a slow child from a hung one.
const PROBE_TIMEOUT_MS = 60_000;

function runProbe(endpoint: string): Promise<void> {
  return new Promise((resolvePromise, reject) => {
    execFile(
      process.execPath,
      [
        '--import',
        'tsx',
        resolve(process.cwd(), 'test/fixtures/otel-bootstrap-probe.ts'),
      ],
      {
        env: { ...process.env, OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: endpoint },
        timeout: PROBE_TIMEOUT_MS,
      },
      (error, _stdout, stderr) => {
        if (error === null) {
          resolvePromise();
          return;
        }
        // `execFile` kills a child that outlives `timeout`, and a killed child
        // writes nothing, so the message must say it was the clock.
        reject(
          new Error(
            error.killed === true
              ? `probe exceeded ${PROBE_TIMEOUT_MS} ms and was killed (${error.signal ?? 'no signal'}): ${stderr}`
              : `probe failed: ${stderr}`,
          ),
        );
      },
    );
  });
}

// CI Image boot runs with tracing off (OTEL_EXPORTER_OTLP_TRACES_ENDPOINT is
// empty there), and the unit specs build their own processors, so this is the
// one spec that starts the real NodeSDK from open-telemetry.ts and exports over
// OTLP. The probe runs in a child process because the OTLP exporter loads its
// HTTP agent with a dynamic `import()`, which Jest's CommonJS sandbox refuses.
describe('OpenTelemetry bootstrap', () => {
  it(
    'starts the SDK from the configured endpoint and exports a span on shutdown',
    async () => {
      const received: Received[] = [];
      const server = await listenForTraces(received);
      const { port } = server.address() as AddressInfo;

      try {
        await runProbe(`http://127.0.0.1:${port}/v1/traces`);

        const traces = received.filter(({ path }) => path === '/v1/traces');
        expect(traces.length).toBeGreaterThan(0);
        // JSON and protobuf OTLP both carry the span name as plain bytes.
        expect(
          traces.some(({ body }) =>
            body.toString('latin1').includes('otel-bootstrap-probe'),
          ),
        ).toBe(true);
      } finally {
        await new Promise<void>((resolvePromise) =>
          server.close(() => resolvePromise()),
        );
      }
    },
    // Above the probe limit, so the child's own error surfaces first.
    PROBE_TIMEOUT_MS + 15_000,
  );
});

function normalizeHeaders(
  headers: Record<string, string | string[] | undefined>,
): Record<string, string> {
  return Object.fromEntries(
    Object.entries(headers).flatMap(([key, value]) =>
      value === undefined
        ? []
        : [[key.toLowerCase(), Array.isArray(value) ? value.join(',') : value]],
    ),
  );
}

describe('outbound trace context', () => {
  const exporter = new InMemorySpanExporter();
  const processor = new SimpleSpanProcessor({ exporter });
  const sdk = new NodeSDK({
    spanProcessors: [processor],
    // Without readers the SDK exports metrics to a default OTLP collector, and
    // `shutdown` then retries for seconds because none is listening.
    metricReaders: [],
    instrumentations: [
      new UndiciInstrumentation({
        requireParentforSpans: true,
        startSpanHook: (request) =>
          downstreamUrlAttributes(request.origin, request.path),
      }),
    ],
    textMapPropagator: new InboundTraceContextPropagator(),
  });
  const pools: Pool[] = [];
  const resendRequests: Record<string, string>[] = [];
  const jwksRequests: Record<string, string>[] = [];
  const aiServiceRequests: Record<string, string>[] = [];
  const objectStorageRequests: Record<string, string>[] = [];
  let outboundServer: Server;
  let outboundOrigin = '';

  beforeAll(async () => {
    outboundServer = createServer((request, response) => {
      const headers = normalizeHeaders(request.headers);
      if (request.url === '/emails') resendRequests.push(headers);
      if (request.url === '/.well-known/jwks.json') jwksRequests.push(headers);
      if (request.url?.startsWith('/grade') === true)
        aiServiceRequests.push(headers);
      request.on('data', () => undefined);
      request.on('end', () => {
        response.statusCode = 200;
        response.end(
          request.url === '/.well-known/jwks.json'
            ? JSON.stringify({
                keys: [
                  {
                    kty: 'RSA',
                    n: TEST_RSA_2048_MODULUS,
                    e: 'AQAB',
                    alg: 'RS256',
                    kid: 'rsa-1',
                  },
                ],
              })
            : '{}',
        );
      });
    });
    await new Promise<void>((resolvePromise) => {
      outboundServer.listen(0, '127.0.0.1', resolvePromise);
    });
    const { port } = outboundServer.address() as AddressInfo;
    outboundOrigin = `http://127.0.0.1:${port}`;
    sdk.start();
  });

  afterEach(() => {
    exporter.reset();
    resendRequests.length = 0;
    jwksRequests.length = 0;
    aiServiceRequests.length = 0;
    objectStorageRequests.length = 0;
  });

  afterAll(async () => {
    await Promise.all(pools.map((pool) => pool.close()));
    await new Promise<void>((resolvePromise) =>
      outboundServer.close(() => resolvePromise()),
    );
    await sdk.shutdown();
  });

  function outboundPool(): Pool {
    const pool = new Pool(outboundOrigin);
    pools.push(pool);
    return pool;
  }

  it('propagates the active trace on requests to configured AI Service origins', async () => {
    const client = new DownstreamHttpClient(
      { 'ai-writing': outboundOrigin },
      outboundPool(),
      {
        'ai-writing': {
          traceparent:
            '00-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-bbbbbbbbbbbbbbbb-01',
          tracestate: 'vendor=untrusted',
          baggage: 'customer=private',
        },
      },
    );
    const requestTracer = trace.getTracer('outbound-trace-context.test');
    let activeSpanId = '';
    await requestTracer.startActiveSpan('GET /v1/grade', async (span) => {
      try {
        activeSpanId = span.spanContext().spanId;
        await client.request(
          {
            method: 'POST',
            path: '/grade?token=private-query',
            body: { essay: 'private-body' },
          },
          {
            authorization: 'Bearer private-credential',
            requestId: 'req_trace_context_test',
            deadlineMs: 1_000,
            signal: AbortSignal.timeout(1_000),
          },
        );
      } finally {
        span.end();
      }
    });

    expect(aiServiceRequests).toHaveLength(1);
    expect(aiServiceRequests[0]?.['traceparent']).toMatch(
      /^00-[0-9a-f]{32}-[0-9a-f]{16}-0[1-9a-f]$/,
    );
    expect(aiServiceRequests[0]?.['traceparent']?.split('-')[2]).toBe(
      activeSpanId,
    );
    expect(aiServiceRequests[0]).not.toHaveProperty('tracestate');
    expect(aiServiceRequests[0]).not.toHaveProperty('baggage');
    await processor.forceFlush();
    const spans = exporter.getFinishedSpans();
    const outboundSpan = spans.find(
      ({ attributes }) =>
        attributes['url.full'] === `${outboundOrigin}/grade` &&
        attributes['url.query'] === '',
    );
    expect(outboundSpan).toBeDefined();
    const exportedAttributes = JSON.stringify(
      spans.map(({ attributes }) => attributes),
    );
    expect(exportedAttributes).not.toContain('private-query');
    expect(exportedAttributes).not.toContain('private-credential');
    expect(exportedAttributes).not.toContain('private-body');
  });

  it('does not propagate trace context to Resend when its origin overlaps dispatch configuration', async () => {
    const sender = new ResendEmailSender(
      { apiKey: 'resend-test-key' },
      'no-reply@example.com',
      async (_input, init) => {
        const response = await fetch(`${outboundOrigin}/emails`, {
          ...(init?.method === undefined ? {} : { method: init.method }),
          ...(init?.headers === undefined ? {} : { headers: init.headers }),
          ...(init?.body === undefined ? {} : { body: init.body }),
        });
        return {
          status: response.status,
          headers: response.headers,
          body: {
            cancel: async () => {
              await response.body?.cancel();
            },
          },
        };
      },
    );
    await trace
      .getTracer('outbound-trace-context.test')
      .startActiveSpan('POST /v1/email', async (span) => {
        try {
          await sender.send({
            recipient: 'person@example.com',
            subject: 'Verification',
            text: 'Verify your email.',
          });
        } finally {
          span.end();
        }
      });

    expect(resendRequests).toHaveLength(1);
    expect(resendRequests[0]).not.toHaveProperty('traceparent');
    expect(resendRequests[0]).not.toHaveProperty('tracestate');
  });

  it('does not propagate trace context to Organization JWKS when its origin overlaps dispatch configuration', async () => {
    await trace
      .getTracer('outbound-trace-context.test')
      .startActiveSpan('POST /v1/grade', async (span) => {
        try {
          const response = await fetchRemoteJwks(
            'https://api.resend.com/.well-known/jwks.json',
            async (_url, init) => {
              const requestInit: RequestInit = {};
              if (init?.headers !== undefined) {
                requestInit.headers = init.headers;
              }
              return fetch(
                `${outboundOrigin}/.well-known/jwks.json`,
                requestInit,
              );
            },
            () => ({
              resolve4: async () => ['8.8.8.8'],
              resolve6: async () => [],
              cancel: () => undefined,
            }),
          );
          expect(response).toEqual({
            keys: [
              {
                kty: 'RSA',
                n: TEST_RSA_2048_MODULUS,
                e: 'AQAB',
                alg: 'RS256',
                kid: 'rsa-1',
              },
            ],
          });
        } finally {
          span.end();
        }
      });

    expect(jwksRequests).toHaveLength(1);
    expect(jwksRequests[0]).not.toHaveProperty('traceparent');
    expect(jwksRequests[0]).not.toHaveProperty('tracestate');
  });

  it('does not propagate trace context to object storage', async () => {
    type StorageRequest = { readonly headers: Record<string, string> };
    type StorageResponse = {
      readonly response: {
        readonly statusCode: number;
        readonly headers: Record<string, string>;
        readonly body?: undefined;
      };
    };
    const client = new S3Client({
      endpoint: 'https://api.resend.com',
      forcePathStyle: true,
      region: 'us-east-1',
      credentials: {
        accessKeyId: 'access-key',
        secretAccessKey: 'secret-key',
      },
      requestHandler: {
        handle: async (request: StorageRequest): Promise<StorageResponse> => {
          objectStorageRequests.push(normalizeHeaders(request.headers));
          return {
            response: { statusCode: 200, headers: {}, body: undefined },
          };
        },
      },
    });

    try {
      await trace
        .getTracer('outbound-trace-context.test')
        .startActiveSpan('PUT /v1/chart', async (span) => {
          try {
            await client.send(new HeadBucketCommand({ Bucket: 'charts' }));
          } finally {
            span.end();
          }
        });
    } finally {
      client.destroy();
    }

    expect(objectStorageRequests).toHaveLength(1);
    expect(objectStorageRequests[0]).not.toHaveProperty('traceparent');
    expect(objectStorageRequests[0]).not.toHaveProperty('tracestate');
  });
});
