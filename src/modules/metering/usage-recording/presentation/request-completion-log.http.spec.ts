import { AppError } from '@/common/errors/app-error';
import { METRICS_ROUTE_PATH } from '@/common/observability/metrics/metrics';
import {
  API_KEY_ID,
  API_KEY_VALUE,
  GRADE_URL,
  REQUEST_ID_PATTERN,
  TRACE_ID_PATTERN,
  VALID_BODY,
  app,
  dispatcher,
  knobs,
  log,
  matchesPattern,
  metricValue,
  registerCompletionLogHarness,
  usageRepository,
} from '../../../../../test/support/metering/request-completion-log.spec-support';
describe('request completion log over the HTTP boundary', () => {
  registerCompletionLogHarness();
  it('writes one event describing an authenticated graded request', async () => {
    const response = await app.inject({
      method: 'POST',
      url: GRADE_URL,
      headers: { 'idempotency-key': 'completion-success' },
      payload: VALID_BODY,
    });

    expect(response.statusCode).toBe(200);
    expect(response.headers['x-request-id']).toBe(log.only()['request_id']);
    // Fastify's own per-request lines are off, so the completion event is the
    // only line the request writes.
    expect(log.all()).toHaveLength(1);
    const {
      time,
      request_id,
      trace_id,
      total_ms,
      admission_ms,
      completion_ms,
      request_bytes,
      response_bytes,
      idempotent_replay,
      ...event
    } = log.only();
    expect(event).toEqual({
      level: 'info',
      event: 'request_completed',
      client_ip: '127.0.0.1',
      client_ip_source: 'direct_peer',
      method: 'POST',
      route: GRADE_URL,
      http_status: 200,
      outcome: 'success',
      org_id: 'org_local-development',
      operation: 'writing.task1.grade',
      environment: 'development',
      identity_mode: 'declared_id',
      retry_budget: 'keyed_writing',
    });
    expect(typeof time).toBe('number');
    expect(matchesPattern(request_id, REQUEST_ID_PATTERN)).toBe(true);
    expect(matchesPattern(trace_id, TRACE_ID_PATTERN)).toBe(true);
    expect(typeof total_ms).toBe('number');
    expect(typeof admission_ms).toBe('number');
    expect(typeof completion_ms).toBe('number');
    expect(request_bytes).toBe(Buffer.byteLength(JSON.stringify(VALID_BODY)));
    expect(response_bytes).toBe(Number(response.headers['content-length']));
    expect(idempotent_replay).toBe(false);
  });

  it('marks an idempotent replay in the completion event', async () => {
    knobs.idempotencyReplay = true;

    try {
      const response = await app.inject({
        method: 'POST',
        url: GRADE_URL,
        headers: { 'idempotency-key': 'completion-replay' },
        payload: VALID_BODY,
      });

      expect(response.statusCode).toBe(200);
      expect(response.headers['idempotent-replay']).toBe('true');
      expect(log.only()['idempotent_replay']).toBe(true);
    } finally {
      knobs.idempotencyReplay = false;
    }
  });

  it('records the authenticated API key id and address resolved through the proxy', async () => {
    const response = await app.inject({
      method: 'POST',
      url: GRADE_URL,
      headers: {
        'idempotency-key': 'completion-api-key',
        'x-api-key': API_KEY_VALUE,
        'x-forwarded-for': '203.0.113.42',
      },
      payload: VALID_BODY,
    });

    expect(response.statusCode).toBe(200);
    expect(response.headers['x-request-id']).toBe(log.only()['request_id']);
    const {
      time,
      request_id,
      trace_id,
      total_ms,
      admission_ms,
      completion_ms,
      request_bytes,
      response_bytes,
      idempotent_replay,
      ...event
    } = log.only();
    expect(event).toEqual({
      level: 'info',
      event: 'request_completed',
      client_ip: '203.0.113.42',
      client_ip_source: 'nginx',
      method: 'POST',
      route: GRADE_URL,
      http_status: 200,
      outcome: 'success',
      org_id: 'org_local-development',
      operation: 'writing.task1.grade',
      environment: 'development',
      identity_mode: 'declared_id',
      retry_budget: 'keyed_writing',
      api_key_id: API_KEY_ID,
    });
    expect(JSON.stringify(log.all())).not.toContain(API_KEY_VALUE);
    expect(typeof time).toBe('number');
    expect(matchesPattern(request_id, REQUEST_ID_PATTERN)).toBe(true);
    expect(matchesPattern(trace_id, TRACE_ID_PATTERN)).toBe(true);
    expect(typeof total_ms).toBe('number');
    expect(typeof admission_ms).toBe('number');
    expect(typeof completion_ms).toBe('number');
    expect(typeof request_bytes).toBe('number');
    expect(typeof response_bytes).toBe('number');
    expect(idempotent_replay).toBe(false);
  });

  it('reports the same total time the Metering record was written with', async () => {
    const response = await app.inject({
      method: 'POST',
      url: GRADE_URL,
      headers: { 'idempotency-key': 'completion-total' },
      payload: VALID_BODY,
    });

    expect(response.statusCode).toBe(200);
    expect(usageRepository.records).toHaveLength(1);
    expect(log.only()['total_ms']).toBe(usageRepository.records[0]?.totalMs);
  });

  it('includes slow graded admission in response, log, and histograms', async () => {
    const delayMs = 75;
    const totalBefore = await metricValue(
      app,
      'aihub_request_duration_seconds_sum',
    );
    const admissionBefore = await metricValue(
      app,
      'aihub_admission_duration_seconds_sum',
    );
    knobs.admissionDelayMs = delayMs;

    try {
      const response = await app.inject({
        method: 'POST',
        url: GRADE_URL,
        headers: { 'idempotency-key': 'completion-slow-guard' },
        payload: VALID_BODY,
      });

      expect(response.statusCode).toBe(200);
      const totalMs = (
        response.json() as { meta: { timing: { total_ms: number } } }
      ).meta.timing.total_ms;
      const event = log.only();
      expect(totalMs).toBeGreaterThanOrEqual(delayMs - 10);
      expect(event['total_ms']).toBe(totalMs);
      expect(event['admission_ms']).toBeGreaterThanOrEqual(delayMs - 10);
      expect(
        (await metricValue(app, 'aihub_request_duration_seconds_sum')) -
          totalBefore,
      ).toBeGreaterThanOrEqual((delayMs - 10) / 1000);
      expect(
        (await metricValue(app, 'aihub_admission_duration_seconds_sum')) -
          admissionBefore,
      ).toBeGreaterThanOrEqual((delayMs - 10) / 1000);
    } finally {
      knobs.admissionDelayMs = 0;
    }
  });

  it('measures completion through usage persistence and permit release without changing total_ms', async () => {
    usageRepository.delayMs = 40;
    knobs.permitReleaseDelayMs = 40;
    const completionBefore = await metricValue(
      app,
      'aihub_graded_completion_duration_seconds_sum',
    );

    const response = await app.inject({
      method: 'POST',
      url: GRADE_URL,
      headers: { 'idempotency-key': 'completion-settled' },
      payload: VALID_BODY,
    });

    expect(response.statusCode).toBe(200);
    const event = log.only();
    expect(event['completion_ms']).toBeGreaterThanOrEqual(70);
    expect(event['total_ms']).toBeLessThan(event['completion_ms'] as number);
    expect(
      (await metricValue(app, 'aihub_graded_completion_duration_seconds_sum')) -
        completionBefore,
    ).toBeGreaterThanOrEqual(0.07);
    const metrics = String(
      (await app.inject({ method: 'GET', url: METRICS_ROUTE_PATH })).body,
    );
    expect(metrics).toMatch(
      /aihub_graded_completion_duration_seconds_count\{[^}]*operation="writing\.task1\.grade"[^}]*identity_mode="declared_id"[^}]*retry_budget="keyed_writing"[^}]*\} [1-9]/,
    );
  });

  it('preserves successful grading and metering when permit release fails', async () => {
    knobs.permitReleaseUnavailable = true;
    const completionCountBefore = await metricValue(
      app,
      'aihub_graded_completion_duration_seconds_count',
    );
    const dispatch = jest.spyOn(dispatcher, 'dispatch');

    try {
      const response = await app.inject({
        method: 'POST',
        url: GRADE_URL,
        headers: { 'idempotency-key': 'completion-release-outage' },
        payload: VALID_BODY,
      });

      expect(response.statusCode).toBe(200);
      expect(dispatch).toHaveBeenCalledTimes(1);
      expect(usageRepository.records).toHaveLength(1);
      expect(usageRepository.records[0]).toMatchObject({
        outcome: 'success',
        httpStatus: 200,
        billableRequests: 1,
        billingBasis: 'response',
      });
      expect(log.only()).toEqual(
        expect.objectContaining({ http_status: 200, outcome: 'success' }),
      );
      expect(log.only()['completion_ms']).toBeUndefined();
      expect(
        await metricValue(
          app,
          'aihub_graded_completion_duration_seconds_count',
        ),
      ).toBe(completionCountBefore);
    } finally {
      dispatch.mockRestore();
    }
  });

  it('preserves a handler error and its Metering outcome when permit release fails', async () => {
    dispatcher.failWith(
      new AppError({
        code: 'AI_SERVICE_TIMEOUT',
        message: 'AI service request timed out',
        retryable: true,
      }),
      true,
    );
    knobs.permitReleaseUnavailable = true;
    const dispatch = jest.spyOn(dispatcher, 'dispatch');

    try {
      const response = await app.inject({
        method: 'POST',
        url: GRADE_URL,
        headers: { 'idempotency-key': 'completion-release-error' },
        payload: VALID_BODY,
      });

      expect(response.statusCode).toBe(504);
      expect(response.json()).toMatchObject({
        error: { code: 'AI_SERVICE_TIMEOUT' },
      });
      expect(dispatch).toHaveBeenCalledTimes(1);
      expect(usageRepository.records).toHaveLength(1);
      expect(usageRepository.records[0]).toMatchObject({
        outcome: 'downstream_error',
        httpStatus: 504,
        errorCode: 'AI_SERVICE_TIMEOUT',
        billableRequests: 0,
      });
      expect(log.only()).toEqual(
        expect.objectContaining({
          http_status: 504,
          outcome: 'downstream_error',
          error_code: 'AI_SERVICE_TIMEOUT',
        }),
      );
    } finally {
      dispatch.mockRestore();
    }
  });
});
