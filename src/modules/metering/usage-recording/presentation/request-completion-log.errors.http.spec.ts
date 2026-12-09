import { AppError } from '@/common/errors/app-error';
import {
  GRADE_URL,
  VALID_BODY,
  app,
  dispatcher,
  knobs,
  log,
  metricValue,
  registerCompletionLogHarness,
} from '../../../../../test/support/metering/request-completion-log.spec-support';
describe('request completion log over the HTTP boundary', () => {
  registerCompletionLogHarness();
  it('writes one event with the public error code for a validation failure', async () => {
    const response = await app.inject({
      method: 'POST',
      url: GRADE_URL,
      headers: { 'idempotency-key': 'completion-invalid' },
      payload: { question: 'missing the required grading fields' },
    });

    expect(response.statusCode).toBe(400);
    expect(log.only()).toEqual(
      expect.objectContaining({
        http_status: 400,
        level: 'info',
        outcome: 'client_error',
        error_code: 'INVALID_REQUEST',
      }),
    );
  });

  it('writes one event naming the specific downstream failure', async () => {
    dispatcher.failWith(
      new AppError({
        code: 'AI_SERVICE_TIMEOUT',
        message: 'AI service request timed out',
        retryable: true,
      }),
      true,
    );

    const response = await app.inject({
      method: 'POST',
      url: GRADE_URL,
      headers: { 'idempotency-key': 'completion-downstream' },
      payload: VALID_BODY,
    });

    expect(response.statusCode).toBe(504);
    expect(log.only()).toEqual(
      expect.objectContaining({
        http_status: 504,
        outcome: 'downstream_error',
        error_code: 'AI_SERVICE_TIMEOUT',
        level: 'error',
      }),
    );
    const lines = log.all();
    expect(lines).toHaveLength(2);
    const downstreamFailure = lines.find(
      (line) => line['event'] === 'downstream_failed',
    );
    expect(downstreamFailure).toMatchObject({
      level: 'error',
      request_id: log.only()['request_id'],
    });
    expect(typeof downstreamFailure?.['time']).toBe('number');
  });

  it('writes one internal-error event for an unexpected failure', async () => {
    dispatcher.failWith(new Error('something nobody classified'));

    const response = await app.inject({
      method: 'POST',
      url: GRADE_URL,
      headers: { 'idempotency-key': 'completion-unexpected' },
      payload: VALID_BODY,
    });

    expect(response.statusCode).toBe(500);
    expect(log.only()).toEqual(
      expect.objectContaining({
        http_status: 500,
        outcome: 'internal_error',
        error_code: 'INTERNAL_ERROR',
      }),
    );
  });

  it('counts a retry-budget outage by operation and public response outcome', async () => {
    const metricsBefore = await metricValue(app, 'aihub_requests_total');
    knobs.retryBudgetUnavailable = true;

    const response = await app.inject({
      method: 'POST',
      url: GRADE_URL,
      headers: { 'idempotency-key': 'completion-budget-outage' },
      payload: VALID_BODY,
    });

    expect(response.statusCode).toBe(503);
    expect(response.json()).toMatchObject({
      error: {
        code: 'REDIS_UNAVAILABLE',
        retryable: true,
        retry_after_ms: 1_000,
      },
    });
    expect(log.only()).toEqual(
      expect.objectContaining({
        operation: 'writing.task1.grade',
        http_status: 503,
        outcome: 'internal_error',
        error_code: 'REDIS_UNAVAILABLE',
      }),
    );
    expect(await metricValue(app, 'aihub_requests_total')).toBe(
      metricsBefore + 1,
    );
    const metrics = (await app.inject({ method: 'GET', url: '/metrics' })).body;
    expect(metrics).toContain(
      'aihub_requests_total{operation="writing.task1.grade",status="503",outcome="internal_error"}',
    );
  });
});
