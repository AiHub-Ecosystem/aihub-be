import {
  FastifyAdapter,
  type NestFastifyApplication,
} from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import { type Static, type TSchema, Type } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';
import { MockAgent } from 'undici/index.js';

import { AppModule } from '@/app.module';
import { AppError } from '@/common/errors/app-error';
import { registerRequestLifecycle } from '@/common/http/hooks/request-lifecycle.hook';
import { generateRequestId } from '@/common/request-context/request-id';
import { GradeResponseSchema } from '@/contracts/writing/grading';
import { CONCURRENCY_LIMITER } from '@/modules/gateway/admission/application/concurrency-limiter.port';
import { GRADED_ADMISSION } from '@/modules/gateway/admission/application/graded-admission.port';
import { DownstreamHttpClient } from '@/modules/gateway/dispatch/infrastructure/http/downstream-http.client';
import { IDEMPOTENCY_REPOSITORY } from '@/modules/idempotency/application/idempotency-repository.port';
import { InMemoryIdempotencyRepository } from '@/modules/idempotency/testing/in-memory-idempotency.repository';
import { API_KEY_AUTHENTICATOR } from '@/modules/identity/api-keys/application/authentication/api-key-authenticator.port';
import {
  USER_IDENTITY_RESOLVER,
  type UserIdentityResolverPort,
} from '@/modules/identity/user-assertions/application/user-identity-resolver.port';
import { DISPATCH_ATTEMPT_RECORD } from '@/modules/metering/public/dispatch-attempts';
import {
  QUOTA_COUNTER,
  type QuotaCounterPort,
} from '@/modules/metering/public/quota-counter';
import { fixtureJson } from '../../../../../test/support/fixtures/json-fixtures';
import { useTestRuntimeConfiguration } from '../../../../../test/support/runtime/test-runtime-configuration';

const Task1FixtureSchema = Type.Object(
  {
    question: Type.String(),
    url: Type.String(),
    topic: Type.String(),
    essay: Type.String(),
  },
  { additionalProperties: false },
);
const Task2FixtureSchema = Type.Object(
  {
    question: Type.String(),
    topic: Type.String(),
    essay: Type.String(),
  },
  { additionalProperties: false },
);
const GradingResponseSchema = Type.Object({
  data: GradeResponseSchema,
  meta: Type.Object({
    request_id: Type.String(),
    service: Type.String(),
    operation: Type.String(),
    timing: Type.Object({
      downstream_ms: Type.Number(),
      gateway_overhead_ms: Type.Number(),
      total_ms: Type.Number(),
    }),
  }),
});

function fixture<T extends TSchema>(name: string, schema: T): Static<T> {
  return Value.Parse(schema, fixtureJson('ai-writing', name));
}

function rawFixture(name: string): unknown {
  return fixtureJson('ai-writing', name);
}

function gradingResponse(response: { json(): unknown }) {
  return Value.Parse(GradingResponseSchema, response.json());
}

function expectErrorCode(response: { json(): unknown }, code: string): void {
  expect(response.json()).toMatchObject({ error: { code } });
}

const task1Request = fixture('grade-task1.request.json', Task1FixtureSchema);
const task2Request = fixture('grade-task2.request.json', Task2FixtureSchema);

// Auth and rate limiting use shared guards; this file focuses on what is
// actually new for grading: field renaming per task, the shared response
// parser wired end to end, and the coT leak guard from grade-response.adapter.
describe('Writing grading HTTP flow', () => {
  let app: NestFastifyApplication;
  let mockAgent: MockAgent;
  let task1DownstreamCalls = 0;
  let task2DownstreamCalls = 0;
  let dispatchAttemptCalls = 0;
  let quotaCount = 0;
  let retryBudgetUnavailableCalls = 0;
  let admissionUnavailable = false;
  const seenRetryKeys = new Set<string>();

  beforeAll(async () => {
    useTestRuntimeConfiguration({
      AIHUB_ALLOW_UNAUTHENTICATED_DEV: 'true',
      DOWNSTREAM_AI_WRITING_TOKEN: 'writing-token',
      DOWNSTREAM_AI_WRITING_URL: 'https://ai-writing.test',
    });

    mockAgent = new MockAgent();
    mockAgent.disableNetConnect();
    const pool = mockAgent.get('https://ai-writing.test');
    pool
      .intercept({
        method: 'POST',
        path: '/v1/grading-feedback-task1',
        body: JSON.stringify({
          question: task1Request.question,
          topic: task1Request.topic,
          essay: task1Request.essay,
          url: task1Request.url,
        }),
        headers: { authorization: 'Bearer writing-token' },
      })
      .reply(200, () => {
        task1DownstreamCalls += 1;
        return rawFixture('grade-task1.response.json');
      })
      .persist();
    pool
      .intercept({
        method: 'POST',
        path: '/v1/grading-feedback-task2',
        body: JSON.stringify({
          question: task2Request.question,
          topic: task2Request.topic,
          essay: task2Request.essay,
        }),
        headers: { authorization: 'Bearer writing-token' },
      })
      .reply(200, () => {
        task2DownstreamCalls += 1;
        return rawFixture('grade-task2.response.json');
      })
      .persist();

    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(DownstreamHttpClient)
      .useValue(new DownstreamHttpClient('https://ai-writing.test', mockAgent))
      .overrideProvider(IDEMPOTENCY_REPOSITORY)
      .useValue(new InMemoryIdempotencyRepository())
      .overrideProvider(DISPATCH_ATTEMPT_RECORD)
      .useValue({
        beginAttempt: async () => {
          dispatchAttemptCalls += 1;
          return `test-dispatch-attempt-${dispatchAttemptCalls}`;
        },
        recordOutcome: async () => undefined,
      })
      .overrideProvider(API_KEY_AUTHENTICATOR)
      .useValue({
        async authenticate({ environment }: { environment: string }) {
          return {
            organizationId: 'org_quota_replay',
            apiKeyId: 'ak_quota_replay',
            environment,
            scopes: ['writing.grade'],
            rateLimitRpm: 600,
            maxConcurrent: 20,
            monthlyRequestQuota: 1,
            hardStopOnQuota: true,
            allowedEnvironments: [environment],
          };
        },
      })
      .overrideProvider(USER_IDENTITY_RESOLVER)
      .useValue({
        async resolve({ organizationId, generate, value }) {
          return {
            userId: value ?? generate(),
            organizationId,
            scopes: [],
            mode: 'declared_id',
          };
        },
      } satisfies UserIdentityResolverPort)
      .overrideProvider(QUOTA_COUNTER)
      .useValue({
        async read() {
          return quotaCount;
        },
        async increment() {
          quotaCount += 1;
        },
      } satisfies QuotaCounterPort)
      .overrideProvider(CONCURRENCY_LIMITER)
      .useValue({
        acquire: async () => ({
          allowed: true,
          lease: { release: async () => undefined },
        }),
      })
      .overrideProvider(GRADED_ADMISSION)
      .useValue({
        async consume({
          idempotencyKey,
          monthlyRequestQuota,
        }: {
          idempotencyKey?: string;
          monthlyRequestQuota: number | null;
        }) {
          if (admissionUnavailable) {
            throw new AppError({
              code: 'REDIS_UNAVAILABLE',
              message: 'Grading controls are temporarily unavailable',
              retryable: true,
              retryAfterMs: 1_000,
            });
          }
          if (idempotencyKey === 'redis-outage-task2-key') {
            retryBudgetUnavailableCalls += 1;
            throw new AppError({
              code: 'REDIS_UNAVAILABLE',
              message: 'Grading controls are temporarily unavailable',
              retryable: true,
              retryAfterMs: 1_000,
            });
          }
          if (idempotencyKey === 'storm-task2-key') {
            if (seenRetryKeys.has(idempotencyKey)) {
              return { stage: 'retry_budget', retryAfterMs: 60_250 };
            }
            seenRetryKeys.add(idempotencyKey);
          }
          if (
            monthlyRequestQuota !== null &&
            quotaCount >= monthlyRequestQuota
          ) {
            return { stage: 'quota', quota: monthlyRequestQuota };
          }
          return { stage: 'admitted' };
        },
      })
      .compile();

    app = moduleRef.createNestApplication<NestFastifyApplication>(
      new FastifyAdapter({ genReqId: () => generateRequestId() }),
    );
    registerRequestLifecycle(app.getHttpAdapter().getInstance());
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
  });

  afterAll(async () => {
    await app.close();
  });

  it('grades Task 1 against the real fixture, using task_achievement first', async () => {
    const response = await app.inject({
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
    mockAgent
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
        headers: { authorization: 'Bearer writing-token' },
      })
      .reply(200, () => {
        task1DownstreamCalls += 1;
        return rawFixture('grade-task1.response.json');
      });

    const before = task1DownstreamCalls;
    const response = await app.inject({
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
    expect(task1DownstreamCalls).toBe(before + 1);
  });

  it.each([
    ['http', 'http://charts.customer.example/chart.png'],
    ['file', 'file:///etc/passwd'],
    ['userinfo', 'https://user:pass@charts.customer.example/chart.png'],
    ['empty userinfo', 'https://@charts.customer.example/chart.png'],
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
      const beforeDownstreamCalls = task1DownstreamCalls;
      const beforeDispatchAttempts = dispatchAttemptCalls;
      const response = await app.inject({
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
      expect(task1DownstreamCalls).toBe(beforeDownstreamCalls);
      expect(dispatchAttemptCalls).toBe(beforeDispatchAttempts);
    },
  );

  it('replays a completed Task 1 result and marks the response', async () => {
    const headers = { 'idempotency-key': 'fixture-task1-replay' };
    const payload = {
      question: task1Request.question,
      chart_type: task1Request.topic,
      essay: task1Request.essay,
      image_url: task1Request.url,
    };

    const first = await app.inject({
      method: 'POST',
      url: '/v1/ielts/writing/task1/grade',
      headers,
      payload,
    });
    const replay = await app.inject({
      method: 'POST',
      url: '/v1/ielts/writing/task1/grade',
      headers,
      payload,
    });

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
    const before = task1DownstreamCalls;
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

    const first = await app.inject(request);
    expect(first.statusCode).toBe(200);
    const identity = first.headers['x-user-identity'];
    if (typeof identity !== 'string') throw new Error('Missing generated ID');

    const replay = await app.inject(request);
    expect(replay.statusCode).toBe(200);
    expect(replay.headers['idempotent-replay']).toBe('true');
    expect(replay.headers['x-user-identity']).toBe(identity);

    const explicitReplay = await app.inject({
      ...request,
      headers: { ...request.headers, 'x-user-identity': identity },
    });
    expect(explicitReplay.statusCode).toBe(200);
    expect(explicitReplay.headers['idempotent-replay']).toBe('true');
    expect(task1DownstreamCalls - before).toBe(1);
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
    const beforeDispatchAttempts = dispatchAttemptCalls;
    const beforeDownstreamCalls = task1DownstreamCalls;
    quotaCount = 0;

    const first = await app.inject({
      method: 'POST',
      url: '/v1/ielts/writing/task1/grade',
      headers,
      payload,
    });
    const replay = await app.inject({
      method: 'POST',
      url: '/v1/ielts/writing/task1/grade',
      headers,
      payload,
    });

    expect(first.statusCode).toBe(200);
    expect(replay.statusCode).toBe(200);
    expect(replay.headers['idempotent-replay']).toBe('true');
    expect(gradingResponse(replay).data).toEqual(gradingResponse(first).data);
    expect(quotaCount).toBe(1);
    expect(dispatchAttemptCalls).toBe(beforeDispatchAttempts + 1);
    expect(task1DownstreamCalls).toBe(beforeDownstreamCalls + 1);
  });

  it('rejects a valid Task 1 request without Idempotency-Key before downstream dispatch', async () => {
    const response = await app.inject({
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
    const first = await app.inject({
      method: 'POST',
      url: '/v1/ielts/writing/task1/grade',
      headers,
      payload,
    });
    const mismatch = await app.inject({
      method: 'POST',
      url: '/v1/ielts/writing/task1/grade',
      headers,
      payload: { ...payload, essay: `${payload.essay} changed` },
    });

    expect(first.statusCode).toBe(200);
    expect(mismatch.statusCode).toBe(409);
    expectErrorCode(mismatch, 'IDEMPOTENCY_CONFLICT');
  });

  it('grades Task 2 against the real fixture, using task_response first', async () => {
    const response = await app.inject({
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

    const before = task2DownstreamCalls;
    const first = await app.inject({
      method: 'POST',
      url: '/v1/ielts/writing/task2/grade',
      headers,
      payload,
    });
    const replay = await app.inject({
      method: 'POST',
      url: '/v1/ielts/writing/task2/grade',
      headers,
      payload,
    });

    expect(first.statusCode).toBe(200);
    expect(replay.statusCode).toBe(200);
    expect(task2DownstreamCalls - before).toBe(1);
    expect(replay.headers['idempotent-replay']).toBe('true');
    expect(gradingResponse(replay).data).toEqual(gradingResponse(first).data);
    expect(gradingResponse(replay).meta.timing.downstream_ms).toBe(0);
  });

  it('refuses an over-budget same-key retry before replay or another dispatch', async () => {
    const before = task2DownstreamCalls;
    const request = {
      method: 'POST' as const,
      url: '/v1/ielts/writing/task2/grade',
      headers: { 'idempotency-key': 'storm-task2-key' },
      payload: task2Request,
    };

    const first = await app.inject(request);
    const retry = await app.inject(request);

    expect(first.statusCode).toBe(200);
    expect(retry.statusCode).toBe(429);
    expect(retry.json<unknown>()).toMatchObject({
      error: {
        code: 'RATE_LIMITED',
        retry_after_ms: 60_250,
      },
    });
    expect(retry.headers['retry-after']).toBe('61');
    expect(task2DownstreamCalls - before).toBe(1);
  });

  it('returns a retryable 503 when retry-budget Redis is unavailable on first and repeated attempts', async () => {
    const beforeBudgetCalls = retryBudgetUnavailableCalls;
    const beforeQuota = quotaCount;
    const beforeDispatchAttempts = dispatchAttemptCalls;
    const beforeDownstreamCalls = task2DownstreamCalls;
    const request = {
      method: 'POST' as const,
      url: '/v1/ielts/writing/task2/grade',
      headers: { 'idempotency-key': 'redis-outage-task2-key' },
      payload: task2Request,
    };

    const first = await app.inject(request);
    const repeat = await app.inject(request);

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
    expect(retryBudgetUnavailableCalls).toBe(beforeBudgetCalls + 2);
    expect(quotaCount).toBe(beforeQuota);
    expect(dispatchAttemptCalls).toBe(beforeDispatchAttempts);
    expect(task2DownstreamCalls).toBe(beforeDownstreamCalls);
  });

  it('returns retryable 503 during a Redis admission outage and recovers without dispatching the failed request', async () => {
    const beforeQuota = quotaCount;
    const beforeDownstreamCalls = task1DownstreamCalls;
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

    admissionUnavailable = true;
    const unavailable = await app.inject(request);
    admissionUnavailable = false;
    const recovered = await app.inject(request);

    expect(unavailable.statusCode).toBe(503);
    expect(unavailable.json<unknown>()).toMatchObject({
      error: {
        code: 'REDIS_UNAVAILABLE',
        retryable: true,
        retry_after_ms: 1_000,
      },
    });
    expect(recovered.statusCode).toBe(200);
    expect(quotaCount).toBe(beforeQuota);
    expect(task1DownstreamCalls).toBe(beforeDownstreamCalls + 1);
  });

  it('rejects a Task 2 grading request without Idempotency-Key', async () => {
    const before = task2DownstreamCalls;
    const response = await app.inject({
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
    expect(task2DownstreamCalls).toBe(before);
  });

  it('rejects a Task 2 request that carries an image url, which only Task 1 accepts', async () => {
    const response = await app.inject({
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
    const first = await app.inject({
      method: 'POST',
      url: '/v1/ielts/writing/task2/grade',
      headers,
      payload,
    });
    const mismatch = await app.inject({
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
    const response = await app.inject({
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
