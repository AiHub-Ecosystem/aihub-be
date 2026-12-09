import { METRICS_ROUTE_PATH } from '@/common/observability/metrics/metrics';
import {
  GRADE_BODY_LIMIT,
  GRADE_URL,
  RENAMABLE_ORGANIZATION,
  VALID_BODY,
  app,
  dispatcher,
  exporter,
  log,
  metricValue,
  registerCompletionLogHarness,
  usageRepository,
} from '../../../../../test/support/metering/request-completion-log.spec-support';
describe('request completion log over the HTTP boundary', () => {
  registerCompletionLogHarness();
  it('still writes one event for a body rejected before the application runs', async () => {
    const totalCountBefore = await metricValue(
      app,
      'aihub_request_duration_seconds_count',
    );
    const admissionCountBefore = await metricValue(
      app,
      'aihub_admission_duration_seconds_count',
    );
    const response = await app.inject({
      method: 'POST',
      url: GRADE_URL,
      headers: {
        'content-type': 'application/json',
        'content-length': String(GRADE_BODY_LIMIT + 1),
      },
      payload: '{}',
    });

    expect(response.statusCode).toBe(413);
    expect(log.only()).toEqual(
      expect.objectContaining({
        http_status: 413,
        outcome: 'client_error',
        error_code: 'PAYLOAD_TOO_LARGE',
      }),
    );
    expect(
      (await metricValue(app, 'aihub_request_duration_seconds_count')) -
        totalCountBefore,
    ).toBe(1);
    expect(
      (await metricValue(app, 'aihub_admission_duration_seconds_count')) -
        admissionCountBefore,
    ).toBe(1);

    const metrics = (await app.inject({ method: 'GET', url: '/metrics' })).body;
    expect(metrics).toContain(
      'aihub_request_duration_seconds_count{operation="writing.task1.grade"}',
    );
  });

  it.each([
    ['POST', '/v2/ielts/speaking/grading-jobs', 'speaking.gradingJobs.create'],
    [
      'GET',
      '/v2/ielts/speaking/grading-jobs/sgj_01J8QK3M7XW2P5NRTVA9BCDEFG',
      'speaking.gradingJobs.get',
    ],
    [
      'HEAD',
      '/v2/ielts/speaking/grading-jobs/sgj_01J8QK3M7XW2P5NRTVA9BCDEFG',
      'speaking.gradingJobs.get',
    ],
  ] as const)(
    'labels %s grading-job responses by their declared route',
    async (method, url, operation) => {
      const labels = { operation, status: '401', outcome: 'client_error' };
      const before = await metricValue(app, 'aihub_requests_total', labels);
      const response = await app.inject({ method, url });

      expect(response.statusCode).toBe(401);
      expect(await metricValue(app, 'aihub_requests_total', labels)).toBe(
        before + 1,
      );
    },
  );

  it('logs an unmatched path under a fixed route', async () => {
    const response = await app.inject({
      method: 'GET',
      url: '/scanner/probe',
    });

    expect(response.statusCode).toBe(404);
    expect(response.headers['x-request-id']).toBe(log.only()['request_id']);
    expect(log.only()).toEqual(
      expect.objectContaining({
        method: 'GET',
        route: 'unmatched',
        http_status: 404,
        outcome: 'client_error',
        error_code: 'NOT_FOUND',
      }),
    );
  });

  it('counts paths without catalog operations under one fixed operation label', async () => {
    const paths = [
      '/scanner/probe-alpha?target=alpha',
      '/arbitrary/path-984?target=beta',
    ];
    const labels = {
      operation: 'unmatched',
      status: '404',
      outcome: 'client_error',
    };
    const totalBefore = await metricValue(app, 'aihub_requests_total');
    const unmatchedBefore = await metricValue(
      app,
      'aihub_requests_total',
      labels,
    );

    for (const path of paths) {
      const response = await app.inject({ method: 'GET', url: path });
      expect(response.statusCode).toBe(404);
    }

    expect(await metricValue(app, 'aihub_requests_total')).toBe(
      totalBefore + paths.length,
    );
    const unmatchedAfter = await metricValue(
      app,
      'aihub_requests_total',
      labels,
    );
    expect(unmatchedAfter).toBe(unmatchedBefore + paths.length);

    const payload = String(
      (await app.inject({ method: 'GET', url: METRICS_ROUTE_PATH })).body,
    );
    expect(payload).toContain(
      `aihub_requests_total{operation="unmatched",status="404",outcome="client_error"} ${unmatchedAfter}`,
    );
    for (const path of paths) {
      expect(payload).not.toContain(path);
    }
  });

  it('ignores a client-supplied request id and logs the generated one', async () => {
    const response = await app.inject({
      method: 'POST',
      url: GRADE_URL,
      headers: {
        'idempotency-key': 'completion-forged-id',
        'request-id': 'req_01ARZ3NDEKTSV4RRFFQ69G5FAV',
        'x-request-id': 'req_01ARZ3NDEKTSV4RRFFQ69G5FAV',
      },
      payload: VALID_BODY,
    });

    expect(response.statusCode).toBe(200);
    expect(log.only()['request_id']).not.toBe('req_01ARZ3NDEKTSV4RRFFQ69G5FAV');
    expect(response.headers['x-request-id']).toBe(log.only()['request_id']);
  });

  it('names the trace the request ran inside so a line leads to its spans', async () => {
    const response = await app.inject({
      method: 'POST',
      url: GRADE_URL,
      headers: { 'idempotency-key': 'completion-trace' },
      payload: VALID_BODY,
    });

    expect(response.statusCode).toBe(200);
    const traceId = log.only()['trace_id'];
    for (
      let attempt = 0;
      attempt < 50 &&
      !exporter
        .getFinishedSpans()
        .some((span) => span.spanContext().traceId === traceId);
      attempt += 1
    ) {
      await new Promise((resolve) => setTimeout(resolve, 20)); // real-timer-ok: span export lands after the response in the split harness; poll for the finished span instead of asserting a stale one
    }
    expect(
      exporter
        .getFinishedSpans()
        .some((span) => span.spanContext().traceId === traceId),
    ).toBe(true);
  });

  it('keeps a subsystem failure beside the one completion event', async () => {
    usageRepository.failInserts();

    const response = await app.inject({
      method: 'POST',
      url: GRADE_URL,
      headers: { 'idempotency-key': 'completion-subsystem' },
      payload: VALID_BODY,
    });

    expect(response.statusCode).toBe(200);
    expect(log.completions()).toHaveLength(1);
    expect(
      log.all().some((line) => line['event'] === 'metering_write_failed'),
    ).toBe(true);
  });

  it('keeps credentials, content, and exception detail out of every line', async () => {
    dispatcher.failWith(
      new Error('private-marker', { cause: new Error('private-marker') }),
    );

    // Every channel the spec names, each carrying the same marker: API key,
    // authorization, cookie, signed assertion, query value, path parameter,
    // essay body, and an exception whose message and cause both hold it.
    await app.inject({
      method: 'POST',
      url: GRADE_URL,
      headers: {
        authorization: 'Bearer private-marker',
        cookie: 'refresh=private-marker',
        'idempotency-key': 'completion-markers',
        'x-api-key': 'private-marker',
        'x-user-identity': 'private-marker',
      },
      query: { marker: 'private-marker' },
      payload: { ...VALID_BODY, essay: 'private-marker' },
    });

    await app.inject({
      method: 'PATCH',
      url: RENAMABLE_ORGANIZATION.replace(':organizationId', 'private-marker'),
      headers: { authorization: 'Bearer private-marker' },
      payload: { name: 'private-marker' },
    });

    const lines = log.all();
    expect(lines.length).toBeGreaterThan(0);
    expect(JSON.stringify(lines)).not.toContain('private-marker');
    expect(JSON.stringify(lines)).not.toContain('stack');
    expect(JSON.stringify(lines)).not.toContain('cause');
  });

  it('names a parameterised route by its template, never by its values', async () => {
    const response = await app.inject({
      method: 'PATCH',
      url: RENAMABLE_ORGANIZATION.replace(
        ':organizationId',
        'org_private-marker',
      ),
      headers: { authorization: 'Bearer private-marker' },
      payload: { name: 'private-marker' },
    });

    expect(response.statusCode).toBeGreaterThanOrEqual(400);
    expect(log.only()['route']).toBe(RENAMABLE_ORGANIZATION);
  });
});
