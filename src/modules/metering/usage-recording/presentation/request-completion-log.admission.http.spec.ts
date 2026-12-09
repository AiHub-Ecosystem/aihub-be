import {
  GRADE_URL,
  VALID_BODY,
  app,
  knobs,
  log,
  metricValue,
  registerCompletionLogHarness,
} from '../../../../../test/support/metering/request-completion-log.spec-support';
describe('request completion log over the HTTP boundary', () => {
  registerCompletionLogHarness();
  it('starts admission timing after Writing idempotency work, at dispatch', async () => {
    const delayMs = 75;
    knobs.idempotencyDelayMs = delayMs;
    const admissionBefore = await metricValue(
      app,
      'aihub_admission_duration_seconds_sum',
    );

    try {
      const response = await app.inject({
        method: 'POST',
        url: GRADE_URL,
        headers: { 'idempotency-key': 'completion-slow-idempotency' },
        payload: VALID_BODY,
      });

      expect(response.statusCode).toBe(200);
      const event = log.only();
      expect(event['total_ms']).toBeGreaterThanOrEqual(delayMs - 10);
      expect(event['admission_ms']).toBeGreaterThanOrEqual(delayMs - 10);
      expect(
        (await metricValue(app, 'aihub_admission_duration_seconds_sum')) -
          admissionBefore,
      ).toBeGreaterThanOrEqual((delayMs - 10) / 1000);
    } finally {
      knobs.idempotencyDelayMs = 0;
    }
  });

  it('records admission refusal time before dispatch in the log and histograms', async () => {
    const delayMs = 75;
    const totalBefore = await metricValue(
      app,
      'aihub_request_duration_seconds_sum',
    );
    const admissionBefore = await metricValue(
      app,
      'aihub_admission_duration_seconds_sum',
    );
    knobs.admissionRefusalDelayMs = delayMs;

    try {
      const response = await app.inject({
        method: 'POST',
        url: GRADE_URL,
        payload: VALID_BODY,
      });

      expect(response.statusCode).toBe(429);
      const event = log.only();
      expect(event['level']).toBe('warn');
      expect(event['total_ms']).toBeGreaterThanOrEqual(delayMs - 10);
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
      knobs.admissionRefusalDelayMs = 0;
    }
  });
});
