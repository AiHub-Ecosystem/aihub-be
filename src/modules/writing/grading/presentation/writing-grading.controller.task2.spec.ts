import {
  WritingGradingHarness,
  expectErrorCode,
  gradingResponse,
  task1Request,
  task2Request,
} from '../../../../../test/support/writing/writing-grading.controller.spec-support';

describe('Writing grading HTTP flow', () => {
  const harness = new WritingGradingHarness();

  beforeAll(() => harness.init());

  afterAll(() => harness.close());
  it('grades Task 2 against the real fixture, using task_response first', async () => {
    const response = await harness.app.inject({
      method: 'POST',
      url: '/v1/ielts/writing/task2/grade',
      headers: { 'idempotency-key': 'fixture-task2' },
      payload: {
        question: task2Request.question,
        topic: task2Request.topic,
        essay: task2Request.essay,
      },
    });

    expect(response.statusCode).toBe(200);
    const body = gradingResponse(response);
    expect(body.data.criteria[0]?.id).toBe('task_response');
    expect(body.meta.operation).toBe('writing.task2.grade');
  });

  it('replays a completed Task 2 result and avoids a second downstream call', async () => {
    const headers = { 'idempotency-key': 'fixture-task2-replay' };
    const payload = {
      question: task2Request.question,
      topic: task2Request.topic,
      essay: task2Request.essay,
    };

    const before = harness.task2DownstreamCalls;
    const first = await harness.app.inject({
      method: 'POST',
      url: '/v1/ielts/writing/task2/grade',
      headers,
      payload,
    });
    const replay = await harness.app.inject({
      method: 'POST',
      url: '/v1/ielts/writing/task2/grade',
      headers,
      payload,
    });

    expect(first.statusCode).toBe(200);
    expect(replay.statusCode).toBe(200);
    expect(harness.task2DownstreamCalls - before).toBe(1);
    expect(replay.headers['idempotent-replay']).toBe('true');
    expect(gradingResponse(replay).data).toEqual(gradingResponse(first).data);
    expect(gradingResponse(replay).meta.timing.downstream_ms).toBe(0);
  });

  it('refuses an over-budget same-key retry before replay or another dispatch', async () => {
    const before = harness.task2DownstreamCalls;
    const request = {
      method: 'POST' as const,
      url: '/v1/ielts/writing/task2/grade',
      headers: { 'idempotency-key': 'storm-task2-key' },
      payload: task2Request,
    };

    const first = await harness.app.inject(request);
    const retry = await harness.app.inject(request);

    expect(first.statusCode).toBe(200);
    expect(retry.statusCode).toBe(429);
    expect(retry.json<unknown>()).toMatchObject({
      error: {
        code: 'RATE_LIMITED',
        retry_after_ms: 60_250,
      },
    });
    expect(retry.headers['retry-after']).toBe('61');
    expect(harness.task2DownstreamCalls - before).toBe(1);
  });

  it('returns a retryable 503 when retry-budget Redis is unavailable on first and repeated attempts', async () => {
    const beforeBudgetCalls = harness.retryBudgetUnavailableCalls;
    const beforeQuota = harness.quotaCount;
    const beforeDispatchAttempts = harness.dispatchAttemptCalls;
    const beforeDownstreamCalls = harness.task2DownstreamCalls;
    const request = {
      method: 'POST' as const,
      url: '/v1/ielts/writing/task2/grade',
      headers: { 'idempotency-key': 'redis-outage-task2-key' },
      payload: task2Request,
    };

    const first = await harness.app.inject(request);
    const repeat = await harness.app.inject(request);

    for (const response of [first, repeat]) {
      expect(response.statusCode).toBe(503);
      expect(response.json<unknown>()).toMatchObject({
        error: {
          code: 'REDIS_UNAVAILABLE',
          retryable: true,
          retry_after_ms: 1_000,
        },
      });
    }
    expect(harness.retryBudgetUnavailableCalls).toBe(beforeBudgetCalls + 2);
    expect(harness.quotaCount).toBe(beforeQuota);
    expect(harness.dispatchAttemptCalls).toBe(beforeDispatchAttempts);
    expect(harness.task2DownstreamCalls).toBe(beforeDownstreamCalls);
  });

  it('returns retryable 503 during a Redis admission outage and recovers without dispatching the failed request', async () => {
    const beforeQuota = harness.quotaCount;
    const beforeDownstreamCalls = harness.task1DownstreamCalls;
    const request = {
      method: 'POST' as const,
      url: '/v1/ielts/writing/task1/grade',
      headers: { 'idempotency-key': 'redis-admission-recovery-task1' },
      payload: {
        question: task1Request.question,
        chart_type: task1Request.topic,
        essay: task1Request.essay,
        image_url: task1Request.url,
      },
    };

    harness.admissionUnavailable = true;
    const unavailable = await harness.app.inject(request);
    harness.admissionUnavailable = false;
    const recovered = await harness.app.inject(request);

    expect(unavailable.statusCode).toBe(503);
    expect(unavailable.json<unknown>()).toMatchObject({
      error: {
        code: 'REDIS_UNAVAILABLE',
        retryable: true,
        retry_after_ms: 1_000,
      },
    });
    expect(recovered.statusCode).toBe(200);
    expect(harness.quotaCount).toBe(beforeQuota);
    expect(harness.task1DownstreamCalls).toBe(beforeDownstreamCalls + 1);
  });

  it('rejects a Task 2 grading request without Idempotency-Key', async () => {
    const before = harness.task2DownstreamCalls;
    const response = await harness.app.inject({
      method: 'POST',
      url: '/v1/ielts/writing/task2/grade',
      payload: {
        question: task2Request.question,
        topic: task2Request.topic,
        essay: task2Request.essay,
      },
    });

    expect(response.statusCode).toBe(400);
    expectErrorCode(response, 'INVALID_REQUEST');
    expect(harness.task2DownstreamCalls).toBe(before);
  });

  it('rejects a Task 2 request that carries an image url, which only Task 1 accepts', async () => {
    const response = await harness.app.inject({
      method: 'POST',
      url: '/v1/ielts/writing/task2/grade',
      headers: { 'idempotency-key': 'fixture-task2-invalid' },
      payload: {
        question: task2Request.question,
        topic: task2Request.topic,
        essay: task2Request.essay,
        image_url: 'https://example.com/chart.png',
      },
    });

    expect(response.statusCode).toBe(400);
    expectErrorCode(response, 'INVALID_REQUEST');
  });

  it('rejects a changed Task 2 request under a completed key', async () => {
    const headers = { 'idempotency-key': 'fixture-task2-mismatch' };
    const payload = {
      question: task2Request.question,
      topic: task2Request.topic,
      essay: task2Request.essay,
    };
    const first = await harness.app.inject({
      method: 'POST',
      url: '/v1/ielts/writing/task2/grade',
      headers,
      payload,
    });
    const mismatch = await harness.app.inject({
      method: 'POST',
      url: '/v1/ielts/writing/task2/grade',
      headers,
      payload: { ...payload, topic: 'technology' },
    });

    expect(first.statusCode).toBe(200);
    expect(mismatch.statusCode).toBe(409);
    expectErrorCode(mismatch, 'IDEMPOTENCY_CONFLICT');
  });

  it('rejects a Task 1 request missing the required image url', async () => {
    const response = await harness.app.inject({
      method: 'POST',
      url: '/v1/ielts/writing/task1/grade',
      payload: {
        question: task1Request.question,
        chart_type: task1Request.topic,
        essay: task1Request.essay,
      },
    });

    expect(response.statusCode).toBe(400);
    expectErrorCode(response, 'INVALID_REQUEST');
  });
});
