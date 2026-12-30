import {
  FastifyAdapter,
  type NestFastifyApplication,
} from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import { publicApiMajorV1 } from '../../../../test/support/catalog/public-api-major-v1';

import { AppModule } from '@/app.module';
import { OPERATION_CATALOG } from '@/catalog/operations/operation-catalog';
import { OPERATION_IDS } from '@/catalog/operations/operation-id';
import { isRecord } from '@/common/is-record';
import { buildOpenApiDocument } from '@/openapi/document/build-openapi-document';
import {
  METRICS_ROUTE_PATH,
  recordMetricsCollectorRun,
  setPostgresPoolStatsSource,
} from './metrics';
import { registerMetricsRefresh } from './metrics-refresh';
import { registerMetricsRoute } from './metrics.route';

describe('metrics scrape endpoint', () => {
  let app: NestFastifyApplication;
  let baseUrl: string;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleRef.createNestApplication<NestFastifyApplication>(
      new FastifyAdapter(),
    );

    const fastify = app.getHttpAdapter().getInstance();
    registerMetricsRoute(fastify);

    await app.init();
    await fastify.ready();
    await app.listen(0, '127.0.0.1');

    const address = app.getHttpServer().address();
    const port = isRecord(address) ? address['port'] : undefined;
    baseUrl = typeof port === 'number' ? `http://127.0.0.1:${port}` : '';
  });

  afterAll(async () => {
    await app.close();
  });

  it('answers a scrape without authentication', async () => {
    const response = await fetch(`${baseUrl}${METRICS_ROUTE_PATH}`);

    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('text/plain');
    await expect(response.text()).resolves.toContain('# HELP');
  });

  it('emits request and runtime metric families on the scrape', async () => {
    setPostgresPoolStatsSource(() => [
      { pool: 'runtime', roles: ['runtime'], total: 4, idle: 2, waiting: 1 },
    ]);
    try {
      const payload = await (
        await fetch(`${baseUrl}${METRICS_ROUTE_PATH}`)
      ).text();

      // Present as declared families; a counter with no observation yet emits
      // only its HELP/TYPE header, which is what proves it is registered.
      for (const name of [
        'aihub_requests_total',
        'aihub_request_duration_seconds',
        'aihub_downstream_duration_seconds',
        'aihub_tokens_total',
        'aihub_metering_incomplete_total',
        'aihub_speaking_audio_url_rejected_total',
        'aihub_redis_unavailable_total',
        'aihub_otel_export_failures_total',
        'aihub_otel_dropped_spans_total',
        'aihub_process_cpu_seconds_total',
        'aihub_process_resident_memory_bytes',
        'aihub_process_heap_used_bytes',
        'aihub_event_loop_lag_max_seconds',
        'aihub_event_loop_lag_seconds',
        'aihub_postgres_pool_total',
        'aihub_postgres_pool_idle',
        'aihub_postgres_pool_waiting',
      ]) {
        expect(payload).toContain(`# HELP ${name} `);
      }
      expect(payload).toContain(
        'aihub_postgres_pool_waiting{pool="runtime"} 1',
      );
    } finally {
      setPostgresPoolStatsSource(undefined);
    }
  });

  it('never enters the operation catalog', () => {
    expect(Object.keys(OPERATION_CATALOG)).toEqual(OPERATION_IDS);
    expect(
      Object.values(OPERATION_CATALOG).some((operation) =>
        operation.path.startsWith(METRICS_ROUTE_PATH),
      ),
    ).toBe(false);
  });

  it('surfaces a failed collector without emitting false zero pool values', async () => {
    setPostgresPoolStatsSource(() => {
      throw new Error('database unavailable');
    });
    try {
      const response = await fetch(`${baseUrl}${METRICS_ROUTE_PATH}`);
      const payload = await response.text();

      expect(response.status).toBe(200);
      expect(payload).toMatch(
        /aihub_metrics_collector_runs_total\{collector="postgres_pool",outcome="failure"\} \d+/,
      );
      expect(payload).not.toContain('aihub_postgres_pool_total{');
    } finally {
      setPostgresPoolStatsSource(undefined);
    }
  });

  it('returns collector timeout health through the Fastify metrics route', async () => {
    jest.useFakeTimers();
    const unregister = registerMetricsRefresh(async () => {
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 9_000);
      });
      recordMetricsCollectorRun('dispatch_attempts', 'timeout', 9_000);
    });
    const request = app
      .getHttpAdapter()
      .getInstance()
      .inject({ method: 'GET', url: METRICS_ROUTE_PATH });
    try {
      await jest.advanceTimersByTimeAsync(9_000);
      const response = await request;
      expect(response.statusCode).toBe(200);
      expect(response.body).toMatch(
        /aihub_metrics_collector_runs_total\{collector="dispatch_attempts",outcome="timeout"\} \d+/,
      );
      expect(response.body).not.toContain(
        'aihub_dispatch_attempts_unresolved{',
      );
    } finally {
      unregister();
      jest.useRealTimers();
    }
  });

  it('never enters the generated OpenAPI document', () => {
    const document = buildOpenApiDocument(publicApiMajorV1()) as {
      readonly paths?: Record<string, unknown>;
    };

    expect(Object.keys(document.paths ?? {})).not.toContain(METRICS_ROUTE_PATH);
    expect(JSON.stringify(document)).not.toContain(METRICS_ROUTE_PATH);
  });
});
