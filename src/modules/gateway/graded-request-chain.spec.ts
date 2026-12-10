import { isRecord } from '@/common/is-record';
import { seedAccount } from '@/modules/auth/testing/in-memory/in-memory-auth.state';
import { DownstreamHttpClient } from '@/modules/gateway/dispatch/infrastructure/http/downstream-http.client';
import {
  EXPECTED_ORDER,
  GradedRequestChainHarness,
  completesWhileSpeakingHangs,
  fixture,
  task1Request,
} from '../../../test/support/gateway/graded-request-chain.spec-support';

describe('graded request chain', () => {
  const harness = new GradedRequestChainHarness();

  beforeAll(() => harness.init());

  afterAll(() => harness.close());

  beforeEach(() => harness.reset());
  it('runs every declared step in the declared order on a real request', async () => {
    const response = await harness.app.inject({
      method: 'POST',
      url: '/v1/ielts/writing/task1/grade',
      headers: { 'idempotency-key': 'chain-order-1' },
      payload: {
        question: task1Request.question,
        chart_type: task1Request.topic,
        essay: task1Request.essay,
        image_url: task1Request.url,
      },
    });

    expect(response.statusCode).toBe(200);
    expect(harness.executed).toEqual([...EXPECTED_ORDER]);
  });

  it('lets a client correct one invalid body within the low-volume retry allowance', async () => {
    const idempotencyKey = 'body-correction-retry-budget';
    const validPayload = {
      question: task1Request.question,
      chart_type: task1Request.topic,
      essay: task1Request.essay,
      image_url: task1Request.url,
    };
    const invalid = await harness.app.inject({
      method: 'POST',
      url: '/v1/ielts/writing/task1/grade',
      headers: { 'idempotency-key': idempotencyKey },
      payload: {
        question: task1Request.question,
        chart_type: task1Request.topic,
        essay: 7,
        image_url: task1Request.url,
      },
    });

    expect(invalid.statusCode).toBe(400);
    expect(invalid.json()).toMatchObject({
      error: { code: 'INVALID_REQUEST' },
    });

    const corrected = await harness.app.inject({
      method: 'POST',
      url: '/v1/ielts/writing/task1/grade',
      headers: { 'idempotency-key': idempotencyKey },
      payload: validPayload,
    });

    expect(corrected.statusCode).toBe(200);
    const limited = await harness.app.inject({
      method: 'POST',
      url: '/v1/ielts/writing/task1/grade',
      headers: { 'idempotency-key': idempotencyKey },
      payload: validPayload,
    });
    expect(limited.statusCode).toBe(429);
    expect(limited.json()).toMatchObject({ error: { code: 'RATE_LIMITED' } });
    expect(limited.headers['retry-after']).toBeDefined();
  });

  it('keeps Core Auth and Writing grading responsive while AI Speaking hangs', async () => {
    const client = harness.app.get(DownstreamHttpClient);
    const controllers = Array.from({ length: 10 }, () => new AbortController());
    let speakingSettled = 0;
    const markSettled = (): void => {
      speakingSettled += 1;
    };
    const stalled = controllers.map((controller, index) =>
      client
        .request(
          { method: 'POST', path: '/simulate-provider-hang', body: {} },
          {
            downstream: 'ai-speaking',
            requestId: `req_slow_speaking_${index}`,
            deadlineMs: 30_000,
            signal: controller.signal,
          },
        )
        .then(markSettled, markSettled),
    );
    const settled = Promise.all(stalled);

    try {
      seedAccount(harness.authState, {
        userId: 'usr_01J00000000000000000000000',
        email: 'student@example.test',
        username: 'student',
        passwordHash: 'stored-password-hash',
      });
      // real-timer-ok: the real HTTP request must race the hanging provider
      const auth = await completesWhileSpeakingHangs(
        harness.app.inject({
          method: 'POST',
          url: '/v1/auth/login',
          headers: { 'content-type': 'application/json' },
          payload: {
            email: 'student@example.test',
            password: 'correct-password',
          },
        }),
      );
      expect(auth.statusCode).toBe(200);
      expect(auth.headers['set-cookie']).toBeDefined();

      // real-timer-ok: the real HTTP request must race the hanging provider
      const writing = await completesWhileSpeakingHangs(
        harness.app.inject({
          method: 'POST',
          url: '/v1/ielts/writing/task1/grade',
          headers: { 'idempotency-key': 'slow-speaking-isolation' },
          payload: {
            question: task1Request.question,
            chart_type: task1Request.topic,
            essay: task1Request.essay,
            image_url: task1Request.url,
          },
        }),
      );
      expect(writing.statusCode).toBe(200);

      // Both finished while every Speaking request was still hanging.
      expect(speakingSettled).toBe(0);
    } finally {
      controllers.forEach((controller) => controller.abort());
      await settled;
    }
    expect(speakingSettled).toBe(controllers.length);
  }, 15_000);

  it('authenticates BFF grading requests with the shared client secret', async () => {
    const response = await harness.app.inject({
      method: 'POST',
      url: '/v1/ielts/writing/task1/grade',
      headers: {
        'idempotency-key': 'chain-order-bff',
        'x-aihub-client-secret': 'test-bff-client-secret',
        'x-aihub-visitor-ip': '203.0.113.10',
      },
      payload: {
        question: task1Request.question,
        chart_type: task1Request.topic,
        essay: task1Request.essay,
        image_url: task1Request.url,
      },
    });

    expect(response.statusCode).toBe(200);
    expect(harness.executed).toEqual([...EXPECTED_ORDER]);
  });

  it('creates a practice-session exercise and replays it only for the same session', async () => {
    const provider = fixture('micro-session-v3-gap-filling.response.json');
    const interceptor = harness.mockAgent
      .get('https://ai-writing.test')
      .intercept({
        method: 'POST',
        path: '/v3/create-micro-exercise',
        body: (body) => {
          const input: unknown = JSON.parse(body);
          if (!isRecord(input)) return false;
          const { session_id, references } = input;
          return (
            typeof session_id === 'string' &&
            session_id !== '11111111-1111-4111-8111-111111111111' &&
            input['exercise_index'] === 2 &&
            input['error_code'] === 'CC03' &&
            Array.isArray(references) &&
            references.length === 0
          );
        },
      });
    interceptor.reply(200, provider);

    const request = {
      method: 'POST',
      url: '/v2/ielts/writing/practice-sessions/11111111-1111-4111-8111-111111111111/micro-exercises',
      headers: { 'idempotency-key': 'writing-practice-session-2' },
      payload: {
        exercise_index: 2,
        topic: 'Environment',
        writing_task: 2,
        criterion: 'coherence_cohesion',
        error_code: 'CC03',
      },
    } as const;

    const first = await harness.app.inject(request);
    expect(first.statusCode).toBe(200);
    expect(first.json()).toMatchObject({
      data: { planned_types: provider['planned_types'] },
    });
    const { data } = first.json<{ data: unknown }>();
    expect(data).not.toHaveProperty('usage');

    const replay = await harness.app.inject(request);
    expect(replay.headers['idempotent-replay']).toBe('true');
    expect(replay.json<{ data: unknown }>().data).toEqual(data);
    expect(replay.json()).not.toHaveProperty('end_user_id');

    harness.retryBudgetCounts.clear(); // Exercise the conflict in a new retry-budget window.
    const otherSession = await harness.app.inject({
      ...request,
      url: request.url.replaceAll('1111', '2222'),
    });
    expect(otherSession.statusCode).toBe(409);
    expect(otherSession.json()).toMatchObject({
      error: { code: 'IDEMPOTENCY_CONFLICT' },
    });
  });
});
