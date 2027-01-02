import { isRecord } from '@/common/is-record';
import {
  WritingGradingHarness,
  createSharedIdempotencyRepository,
  expectErrorCode,
  gradingResponse,
  rawFixture,
  task1Request,
} from '../../../../../test/support/writing/writing-grading.controller.spec-support';

describe('Writing grading HTTP flow', () => {
  const harness = new WritingGradingHarness();

  beforeAll(() => harness.init());

  afterAll(() => harness.close());
  it('grades Task 1 against the real fixture, using task_achievement first', async () => {
    const response = await harness.app.inject({
      method: 'POST',
      url: '/v1/ielts/writing/task1/grade',
      headers: { 'idempotency-key': 'fixture-task1-first' },
      payload: {
        question: task1Request.question,
        chart_type: task1Request.topic,
        essay: task1Request.essay,
        image_url: task1Request.url,
      },
    });

    expect(response.statusCode).toBe(200);
    const body = gradingResponse(response);
    expect(body.data.overall_band).toBe(7);
    expect(body.data.criteria.map((c: { id: string }) => c.id)).toEqual([
      'task_achievement',
      'coherence_cohesion',
      'lexical_resource',
      'grammatical_range_accuracy',
    ]);
    expect(body.meta.operation).toBe('writing.task1.grade');
    // The downstream chain-of-thought must never reach a public response.
    expect(response.payload).not.toContain('layer1_errors');
  });

  it('forwards a public HTTPS image URL from a customer host unchanged', async () => {
    const imageUrl = 'https://charts.customer.example/chart.png';
    harness.mockAgent
      .get('https://ai-writing.test')
      .intercept({
        method: 'POST',
        path: '/v1/grading-feedback-task1',
        body: JSON.stringify({
          question: task1Request.question,
          topic: task1Request.topic,
          essay: task1Request.essay,
          url: imageUrl,
        }),
        // ADR-0289: the configured legacy token is never sent.
        headers: (headers: Record<string, string>) =>
          headers['authorization'] === undefined,
      })
      .reply(200, () => {
        harness.task1DownstreamCalls += 1;
        return rawFixture('grade-task1.response.json');
      });

    const before = harness.task1DownstreamCalls;
    const response = await harness.app.inject({
      method: 'POST',
      url: '/v1/ielts/writing/task1/grade',
      headers: { 'idempotency-key': 'fixture-task1-customer-host-image' },
      payload: {
        question: task1Request.question,
        chart_type: task1Request.topic,
        essay: task1Request.essay,
        image_url: imageUrl,
      },
    });

    expect(response.statusCode).toBe(200);
    expect(harness.task1DownstreamCalls).toBe(before + 1);
  });

  it.each([
    ['declared_id', 'learner_v1'],
    ['signed_assertion', 'signed:learner_v1'],
  ] as const)(
    'sends the unchanged Organization ID, End-User ID and %s mode, and no bearer token, to AI Writing',
    async (identityMode, identityHeader) => {
      const imageUrl = `https://charts.customer.example/identity-${identityMode}.png`;
      const previousQuota = harness.quotaCount;
      harness.quotaCount = 0;
      try {
        harness.mockAgent
          .get('https://ai-writing.test')
          .intercept({
            method: 'POST',
            path: '/v1/grading-feedback-task1',
            body: JSON.stringify({
              question: task1Request.question,
              topic: task1Request.topic,
              essay: task1Request.essay,
              url: imageUrl,
            }),
            headers: (headers: Record<string, string>) =>
              headers['authorization'] === undefined &&
              headers['x-aihub-organization-id'] === 'org_quota_replay' &&
              headers['x-aihub-user-id'] === 'learner_v1' &&
              headers['x-aihub-user-identity-mode'] === identityMode,
          })
          .reply(200, () => {
            harness.task1DownstreamCalls += 1;
            return rawFixture('grade-task1.response.json');
          });

        const before = harness.task1DownstreamCalls;
        const response = await harness.app.inject({
          method: 'POST',
          url: '/v1/ielts/writing/task1/grade',
          headers: {
            'x-api-key': 'writing-v1-identity-key',
            'x-user-identity': identityHeader,
            'idempotency-key': `fixture-task1-identity-${identityMode}`,
          },
          payload: {
            question: task1Request.question,
            chart_type: task1Request.topic,
            essay: task1Request.essay,
            image_url: imageUrl,
          },
        });

        expect(response.statusCode).toBe(200);
        expect(harness.task1DownstreamCalls).toBe(before + 1);
      } finally {
        harness.quotaCount = previousQuota;
      }
    },
  );

  it.each([
    ['http', 'http://charts.customer.example/chart.png'],
    ['file', 'file:///etc/passwd'],
    ['userinfo', 'https://user:pass@charts.customer.example/chart.png'],
    ['empty userinfo', 'https://@charts.customer.example/chart.png'],
    ['public IPv4', 'https://8.8.8.8/chart.png'],
    ['private IPv4', 'https://10.0.0.5/chart.png'],
    ['loopback IPv4', 'https://127.0.0.1/chart.png'],
    ['short IPv4 loopback form', 'https://127.1/chart.png'],
    ['link-local IPv4', 'https://169.254.169.254/latest/meta-data/'],
    ['unspecified IPv4', 'https://0.0.0.0/chart.png'],
    ['multicast IPv4', 'https://224.0.0.1/chart.png'],
    ['loopback IPv6', 'https://[::1]/chart.png'],
    ['private IPv6', 'https://[fc00::1]/chart.png'],
    ['link-local IPv6', 'https://[fe80::1]/chart.png'],
    ['multicast IPv6', 'https://[ff02::1]/chart.png'],
    ['localhost name', 'https://localhost/chart.png'],
    ['private-use .internal name', 'https://metadata.google.internal/'],
    ['single-label name', 'https://intranet/chart.png'],
    ['non-default port', 'https://charts.customer.example:8443/chart.png'],
    ['oversized URL', `https://charts.customer.example/${'a'.repeat(2_001)}`],
  ])(
    'rejects unsafe Task 1 image URL (%s) before dispatch',
    async (kind, imageUrl) => {
      const beforeDownstreamCalls = harness.task1DownstreamCalls;
      const beforeDispatchAttempts = harness.dispatchAttemptCalls;
      const response = await harness.app.inject({
        method: 'POST',
        url: '/v1/ielts/writing/task1/grade',
        headers: {
          'idempotency-key': `fixture-task1-rejected-${kind.toLowerCase().replaceAll(' ', '-')}`,
        },
        payload: {
          question: task1Request.question,
          chart_type: task1Request.topic,
          essay: task1Request.essay,
          image_url: imageUrl,
        },
      });

      expect(response.statusCode).toBe(400);
      expectErrorCode(response, 'INVALID_REQUEST');
      expect(harness.task1DownstreamCalls).toBe(beforeDownstreamCalls);
      expect(harness.dispatchAttemptCalls).toBe(beforeDispatchAttempts);
    },
  );

  async function gradeTask1Twice(
    headers: Record<string, string>,
    payload: Record<string, unknown>,
  ) {
    const first = await harness.app.inject({
      method: 'POST',
      url: '/v1/ielts/writing/task1/grade',
      headers,
      payload,
    });
    const replay = await harness.app.inject({
      method: 'POST',
      url: '/v1/ielts/writing/task1/grade',
      headers,
      payload,
    });
    return { first, replay };
  }

  it('replays a completed Task 1 result and marks the response', async () => {
    const headers = { 'idempotency-key': 'fixture-task1-replay' };
    const payload = {
      question: task1Request.question,
      chart_type: task1Request.topic,
      essay: task1Request.essay,
      image_url: task1Request.url,
    };

    const { first, replay } = await gradeTask1Twice(headers, payload);

    expect(first.statusCode).toBe(200);
    expect(replay.statusCode).toBe(200);
    expect(replay.headers['idempotent-replay']).toBe('true');
    expect(gradingResponse(replay).data).toEqual(gradingResponse(first).data);
    expect(gradingResponse(replay).meta.timing.downstream_ms).toBe(0);
    expect(gradingResponse(replay).meta.request_id).not.toBe(
      gradingResponse(first).meta.request_id,
    );
  });

  it('replays a Production submission with the generated identity and dispatches once', async () => {
    const before = harness.task1DownstreamCalls;
    const request = {
      method: 'POST',
      url: '/v1/ielts/writing/task1/grade',
      headers: {
        host: 'api.aihubproduction.com',
        'x-api-key': 'production-api-key',
        'idempotency-key': 'generated-identity-replay',
      },
      payload: {
        question: task1Request.question,
        chart_type: task1Request.topic,
        essay: task1Request.essay,
        image_url: task1Request.url,
      },
    } as const;

    const first = await harness.app.inject(request);
    expect(first.statusCode).toBe(200);
    const identity = first.headers['x-user-identity'];
    if (typeof identity !== 'string') throw new Error('Missing generated ID');

    const replay = await harness.app.inject(request);
    expect(replay.statusCode).toBe(200);
    expect(replay.headers['idempotent-replay']).toBe('true');
    expect(replay.headers['x-user-identity']).toBe(identity);

    const explicitReplay = await harness.app.inject({
      ...request,
      headers: { ...request.headers, 'x-user-identity': identity },
    });
    expect(explicitReplay.statusCode).toBe(200);
    expect(explicitReplay.headers['idempotent-replay']).toBe('true');
    expect(harness.task1DownstreamCalls - before).toBe(1);
  });

  it('serves a completed replay at exhausted monthly quota without another bill or dispatch', async () => {
    const headers = {
      'x-api-key': 'quota-replay-key',
      'x-user-identity': 'quota-replay-user',
      'idempotency-key': 'quota-replay-completed',
    };
    const payload = {
      question: task1Request.question,
      chart_type: task1Request.topic,
      essay: task1Request.essay,
      image_url: task1Request.url,
    };
    const beforeDispatchAttempts = harness.dispatchAttemptCalls;
    const beforeDownstreamCalls = harness.task1DownstreamCalls;
    harness.quotaCount = 0;

    const { first, replay } = await gradeTask1Twice(headers, payload);

    expect(first.statusCode).toBe(200);
    expect(replay.statusCode).toBe(200);
    expect(replay.headers['idempotent-replay']).toBe('true');
    expect(gradingResponse(replay).data).toEqual(gradingResponse(first).data);
    expect(harness.quotaCount).toBe(1);
    expect(harness.dispatchAttemptCalls).toBe(beforeDispatchAttempts + 1);
    expect(harness.task1DownstreamCalls).toBe(beforeDownstreamCalls + 1);
  });

  it('rejects a valid Task 1 request without Idempotency-Key before downstream dispatch', async () => {
    const response = await harness.app.inject({
      method: 'POST',
      url: '/v1/ielts/writing/task1/grade',
      payload: {
        question: task1Request.question,
        chart_type: task1Request.topic,
        essay: task1Request.essay,
        image_url: task1Request.url,
      },
    });

    expect(response.statusCode).toBe(400);
    expectErrorCode(response, 'INVALID_REQUEST');
  });

  it('rejects a changed Task 1 request under a completed key', async () => {
    const headers = { 'idempotency-key': 'fixture-task1-mismatch' };
    const payload = {
      question: task1Request.question,
      chart_type: task1Request.topic,
      essay: task1Request.essay,
      image_url: task1Request.url,
    };
    const first = await harness.app.inject({
      method: 'POST',
      url: '/v1/ielts/writing/task1/grade',
      headers,
      payload,
    });
    const mismatch = await harness.app.inject({
      method: 'POST',
      url: '/v1/ielts/writing/task1/grade',
      headers,
      payload: { ...payload, essay: `${payload.essay} changed` },
    });

    expect(first.statusCode).toBe(200);
    expect(mismatch.statusCode).toBe(409);
    expectErrorCode(mismatch, 'IDEMPOTENCY_CONFLICT');
  });
});

describe('Writing cross-environment idempotency HTTP flow (#2402)', () => {
  const sharedIdempotency = createSharedIdempotencyRepository();
  const sandboxResponse = () => {
    const base = rawFixture('grade-task1.response.json');
    if (isRecord(base) && isRecord(base['data'])) {
      return { ...base, data: { ...base['data'], overall_band: 5.5 } };
    }
    return base;
  };
  const productionResponse = () => rawFixture('grade-task1.response.json');
  const sandbox = new WritingGradingHarness({
    idempotency: sharedIdempotency,
    databaseScope: 'sandbox',
    task1Response: sandboxResponse,
  });
  const production = new WritingGradingHarness({
    idempotency: sharedIdempotency,
    databaseScope: 'production',
    task1Response: productionResponse,
  });

  const payload = {
    question: task1Request.question,
    chart_type: task1Request.topic,
    essay: task1Request.essay,
    image_url: task1Request.url,
  };

  function sendTask1(
    environment: 'sandbox' | 'production',
    identityHeader: string,
    idempotencyKey: string,
  ) {
    const target = environment === 'sandbox' ? sandbox : production;
    return target.app.inject({
      method: 'POST',
      url: '/v1/ielts/writing/task1/grade',
      headers: {
        host: `${environment}.test`,
        'x-api-key': `sk_${environment}_shared`,
        'x-user-identity': identityHeader,
        'idempotency-key': idempotencyKey,
      },
      payload,
    });
  }

  beforeAll(async () => {
    await sandbox.init();
    await production.init();
  });

  afterAll(async () => {
    await sandbox.close();
    await production.close();
  });

  it.each([
    ['declared_id', 'student_shared_1'],
    ['signed_assertion', 'signed:student_shared_2'],
  ])(
    'dispatches Sandbox and Production independently in both directions for %s (#2402)',
    async (_mode, identityHeader) => {
      production.quotaCount = 0;
      const forwardKey = `sbx-to-prod-${identityHeader}`;
      const sbxFirst = await sendTask1('sandbox', identityHeader, forwardKey);
      const prodSecond = await sendTask1(
        'production',
        identityHeader,
        forwardKey,
      );
      expect(sbxFirst.statusCode).toBe(200);
      expect(prodSecond.statusCode).toBe(200);
      expect(prodSecond.headers['idempotent-replay']).toBeUndefined();
      expect(gradingResponse(sbxFirst).data.overall_band).toBe(5.5);
      expect(gradingResponse(prodSecond).data.overall_band).toBe(7);

      // Same-environment replays still hit their own stored response.
      const sbxReplay = await sendTask1('sandbox', identityHeader, forwardKey);
      expect(sbxReplay.headers['idempotent-replay']).toBe('true');
      expect(gradingResponse(sbxReplay).data.overall_band).toBe(5.5);

      // Reverse direction: Production first, then Sandbox.
      production.quotaCount = 0;
      const reverseKey = `prod-to-sbx-${identityHeader}`;
      const prodFirst = await sendTask1(
        'production',
        identityHeader,
        reverseKey,
      );
      const sbxSecond = await sendTask1('sandbox', identityHeader, reverseKey);
      expect(prodFirst.statusCode).toBe(200);
      expect(sbxSecond.statusCode).toBe(200);
      expect(sbxSecond.headers['idempotent-replay']).toBeUndefined();
      expect(gradingResponse(prodFirst).data.overall_band).toBe(7);
      expect(gradingResponse(sbxSecond).data.overall_band).toBe(5.5);
    },
  );

  it('does not bypass exhausted Production quota using a Sandbox completed replay (#2402)', async () => {
    const sbxOnlyKey = 'sbx-completed-only-quota-key';
    const sbxRes = await sendTask1('sandbox', 'student_quota', sbxOnlyKey);
    expect(sbxRes.statusCode).toBe(200);

    production.quotaCount = 1; // monthlyRequestQuota = 1 in harness
    const prodExhausted = await sendTask1(
      'production',
      'student_quota',
      sbxOnlyKey,
    );
    expect(prodExhausted.statusCode).toBe(429);
    expectErrorCode(prodExhausted, 'QUOTA_EXCEEDED');
  });
});
