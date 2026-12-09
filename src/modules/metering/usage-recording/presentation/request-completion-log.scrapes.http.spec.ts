import { request as httpRequest } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';

import { METRICS_ROUTE_PATH } from '@/common/observability/metrics/metrics';
import { ApiKeyGuard } from '@/modules/identity/api-keys/presentation/guards/api-key.guard';
import { getOwnPrototypeMethod } from '../../../../../test/support/gateway/own-prototype-method';
import {
  GRADE_URL,
  VALID_BODY,
  app,
  dispatcher,
  expectUnmatchedOkWithoutCompletion,
  log,
  metricValue,
  registerCompletionLogHarness,
  runtimeConfiguration,
} from '../../../../../test/support/metering/request-completion-log.spec-support';
describe('request completion log over the HTTP boundary', () => {
  registerCompletionLogHarness();
  it('counts a graded request in the scrape endpoint', async () => {
    await app.inject({
      method: 'POST',
      url: GRADE_URL,
      headers: { 'content-type': 'application/json' },
      payload: VALID_BODY,
    });

    const payload = (await app.inject({ method: 'GET', url: '/metrics' })).body;

    // The catalog's own identifier is the only operation label value, never
    // the URL the caller asked for.
    expect(payload).toContain(
      'aihub_requests_total{operation="writing.task1.grade"',
    );
    expect(payload).toContain('aihub_downstream_duration_seconds_count');
    expect(payload).toContain('aihub_request_duration_seconds_count');
  });

  it('counts metrics scrapes without logging completion events', async () => {
    await expectUnmatchedOkWithoutCompletion(app, log, METRICS_ROUTE_PATH);
  });

  it('records a delayed API-key refusal without creating Metering evidence', async () => {
    const delayMs = 75;
    const slowLogWriteMs = 20;
    const apiKeyRefusalLabels = {
      operation: 'writing.task1.grade',
      status: '401',
      outcome: 'client_error',
    };
    const requestsBefore = await metricValue(app, 'aihub_requests_total');
    const apiKeyRefusalsBefore = await metricValue(
      app,
      'aihub_requests_total',
      apiKeyRefusalLabels,
    );
    const totalBefore = await metricValue(
      app,
      'aihub_request_duration_seconds_sum',
    );
    const admissionBefore = await metricValue(
      app,
      'aihub_admission_duration_seconds_sum',
    );
    const original = getOwnPrototypeMethod(
      ApiKeyGuard.prototype,
      'canActivate',
    );
    const delayGuard = jest
      .spyOn(ApiKeyGuard.prototype, 'canActivate')
      .mockImplementation(async function (this: ApiKeyGuard, context) {
        await new Promise<void>((resolve) => setTimeout(resolve, delayMs)); // real-timer-ok: this test verifies wall-clock duration metrics
        return original.call(this, context);
      });
    const originalWrite = log.write.bind(log);
    const slowLogWrite = jest.spyOn(log, 'write').mockImplementation((line) => {
      const startedAt = performance.now();
      while (performance.now() - startedAt < slowLogWriteMs) {
        // Simulate synchronous log serialization/backpressure before metrics.
      }
      originalWrite(line);
    });
    runtimeConfiguration.AIHUB_ALLOW_UNAUTHENTICATED_DEV = false;

    try {
      const response = await app.inject({
        method: 'POST',
        url: GRADE_URL,
        payload: VALID_BODY,
      });

      expect(response.statusCode).toBe(401);
      expect(response.headers['x-request-id']).toBe(log.only()['request_id']);
      expect(log.only()['level']).toBe('warn');
    } finally {
      runtimeConfiguration.AIHUB_ALLOW_UNAUTHENTICATED_DEV = true;
      delayGuard.mockRestore();
      slowLogWrite.mockRestore();
    }

    const event = log.only();
    expect(event['total_ms']).toBeGreaterThanOrEqual(delayMs - 10);
    expect(event['admission_ms']).toBeGreaterThanOrEqual(delayMs - 10);
    expect(event['outcome']).toBe('client_error');
    expect(event['client_ip_source']).toBe('direct_peer');
    expect(Object.keys(event)).not.toContain('api_key_id');
    expect(Object.keys(event)).not.toContain('org_id');
    expect(Object.keys(event)).not.toContain('operation');
    expect(Object.keys(event)).not.toContain('environment');
    expect(await metricValue(app, 'aihub_requests_total')).toBe(
      requestsBefore + 1,
    );
    expect(
      await metricValue(app, 'aihub_requests_total', apiKeyRefusalLabels),
    ).toBe(apiKeyRefusalsBefore + 1);
    expect(
      (await metricValue(app, 'aihub_request_duration_seconds_sum')) -
        totalBefore,
    ).toBeCloseTo((event['total_ms'] as number) / 1000, 8);
    expect(
      (await metricValue(app, 'aihub_admission_duration_seconds_sum')) -
        admissionBefore,
    ).toBeGreaterThanOrEqual((delayMs - 10) / 1000);
  });

  it('writes no event for a request the client abandoned before a response', async () => {
    const stalled = dispatcher.stall();
    const address = app.getHttpServer().address();
    if (address === null || typeof address === 'string') {
      throw new Error('expected the test server to listen on a TCP port');
    }
    const { port }: AddressInfo = address;
    const body = JSON.stringify(VALID_BODY);

    // The server must have seen the connection close before the handler is
    // released; otherwise it can still write the reply, and the event is then
    // legitimate.
    const serverSawClose = new Promise<void>((resolve) => {
      app
        .getHttpServer()
        .once('connection', (socket: Socket) =>
          socket.once('close', () => resolve()),
        );
    });
    const clientLeft = new Promise<void>((resolve) => {
      const outgoing = httpRequest(
        {
          host: '127.0.0.1',
          port,
          method: 'POST',
          path: GRADE_URL,
          headers: {
            'content-type': 'application/json',
            'content-length': Buffer.byteLength(body),
            'idempotency-key': 'completion-abandoned',
          },
        },
        () => undefined,
      );
      outgoing.on('error', () => resolve());
      outgoing.on('close', () => resolve());
      outgoing.end(body);
      // The dispatcher is reached only once the request is past every hook, so
      // the client leaves while the server is still working on it.
      void stalled.started.then(() => outgoing.destroy());
    });

    await clientLeft;
    await serverSawClose;
    stalled.release();
    // The server's late reply has nowhere to go; give it time to finish.
    await new Promise((resolve) => setTimeout(resolve, 50)); // real-timer-ok: the disconnected HTTP socket needs real event-loop time to finish its late response

    expect(log.completions()).toHaveLength(0);
  });

  it('counts a health response without logging it', async () => {
    await expectUnmatchedOkWithoutCompletion(app, log, '/health');
  });
});
