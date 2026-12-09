import fastifyCookie from '@fastify/cookie';
import {
  GUARDS_METADATA,
  INTERCEPTORS_METADATA,
} from '@nestjs/common/constants';
import {
  FastifyAdapter,
  type NestFastifyApplication,
} from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import { MockAgent } from 'undici/index.js';

import { AppModule } from '@/app.module';
import { OPERATION_CATALOG } from '@/catalog/operations/operation-catalog';
import { AppError } from '@/common/errors/app-error';
import type { ErrorEnvelope } from '@/common/errors/error-envelope';
import { registerRequestLifecycle } from '@/common/http/hooks/request-lifecycle.hook';
import { isRecord } from '@/common/is-record';
import { generateRequestId } from '@/common/request-context/request-id';
import type { InternalAIServiceResponse } from '@/downstream/downstream.types';
import { USER_ACCOUNT_REPOSITORY } from '@/modules/auth/accounts/application/user-account.port';
import { PASSWORD_HASHER } from '@/modules/auth/local-credentials/application/password-hasher.port';
import { AUTH_MFA_SERVICE } from '@/modules/auth/mfa/application/auth-mfa-repository.port';
import { AUTH_RATE_LIMITER } from '@/modules/auth/rate-limit/application/auth-rate-limiter.port';
import {
  type InMemoryAuthState,
  createInMemoryAuthState,
  seedAccount,
} from '@/modules/auth/testing/in-memory/in-memory-auth.state';
import { InMemoryRefreshSessionAdapter } from '@/modules/auth/testing/in-memory/in-memory-refresh-session.adapter';
import { InMemoryUserAccountAdapter } from '@/modules/auth/testing/in-memory/in-memory-user-account.adapter';
import {
  AccessTokenIssuerFake,
  HasherFake,
  LimiterFake,
  MfaFake,
  RefreshTokenIssuerFake,
} from '@/modules/auth/testing/local-auth.controller.spec-support';
import { USER_ACCESS_TOKEN_ISSUER } from '@/modules/auth/web-sessions/application/access-token/user-access-token.port';
import { REFRESH_SESSION_REPOSITORY } from '@/modules/auth/web-sessions/application/refresh/refresh-session-repository.port';
import { REFRESH_TOKEN_ISSUER } from '@/modules/auth/web-sessions/application/refresh/refresh-token.port';
import { WEB_SESSION_CLIENT_SECRET } from '@/modules/auth/web-sessions/application/web-session-client-secret.port';
import { CONCURRENCY_LIMITER } from '@/modules/gateway/admission/application/concurrency-limiter.port';
import {
  GRADED_ADMISSION,
  type GradedAdmissionDecision,
  type GradedAdmissionRequest,
} from '@/modules/gateway/admission/application/graded-admission.port';
import { OPERATION_SUSPENSION } from '@/modules/gateway/admission/application/operation-suspension.port';
import { DownstreamHttpClient } from '@/modules/gateway/dispatch/infrastructure/http/downstream-http.client';
import { DownstreamCircuitBreakers } from '@/modules/gateway/dispatch/infrastructure/protection/downstream-circuit-breakers';
import { IDEMPOTENCY_REPOSITORY } from '@/modules/idempotency/application/idempotency-repository.port';
import { InMemoryIdempotencyRepository } from '@/modules/idempotency/testing/in-memory-idempotency.repository';
import { DISPATCH_ATTEMPT_RECORD } from '@/modules/metering/public/dispatch-attempts';
import { noOpDispatchAttemptRecord } from '@/modules/metering/testing/no-op-dispatch-attempt-record';
import { SpeakingGradingController } from '@/modules/speaking/grading/presentation/speaking-grading.controller';
import { SpeakingV2Controller } from '@/modules/speaking/grading/presentation/speaking-v2.controller';
import {
  WritingExerciseController,
  WritingGradingController,
  WritingV2GradingController,
} from '@/modules/writing/public/grading';
import { fixtureJson } from '../../../test/support/fixtures/json-fixtures';
import {
  GRADED_REQUEST_GUARDS,
  GRADED_REQUEST_INTERCEPTORS,
  GRADED_REQUEST_OPERATIONS,
  REQUIRED_OPERATION_METADATA,
} from '../../../test/support/gateway/cross-module-identity';
import { useTestRuntimeConfiguration } from '../../../test/support/runtime/test-runtime-configuration';

function operationsServedBy(controller: { prototype: object }): string[] {
  const prototype = controller.prototype as Record<string, unknown>;
  const operations: string[] = [];
  for (const name of Object.getOwnPropertyNames(prototype)) {
    const method = prototype[name];
    if (typeof method !== 'function') {
      continue;
    }
    const operation: unknown = Reflect.getMetadata(
      REQUIRED_OPERATION_METADATA,
      method,
    );
    if (typeof operation === 'string') {
      operations.push(operation);
    }
  }
  return operations;
}

function fixture(name: string): Record<string, unknown> {
  const value = fixtureJson('ai-writing', name);
  if (!isRecord(value)) throw new Error(`Fixture ${name} must be an object`);
  return value;
}

function providerFailureSample(name: string) {
  const sample = fixture(name);
  if (
    typeof sample['status'] !== 'number' ||
    !isRecord(sample['headers']) ||
    !isRecord(sample['body'])
  ) {
    throw new Error('provider failure sample is incomplete');
  }
  const headers: Record<string, string> = {};
  for (const [key, value] of Object.entries(sample['headers'])) {
    if (typeof value !== 'string') {
      throw new Error('provider failure sample has an invalid header');
    }
    headers[key] = value;
  }
  return { status: sample['status'], headers, body: sample['body'] };
}

const task1Request = fixture('grade-task1.request.json') as {
  question: string;
  url: string;
  topic: string;
  essay: string;
};

const microExerciseRequest = {
  topic: 'education',
  writing_task: 2,
  criterion: 'grammatical_range_accuracy',
  error_code: 'provider-added-code',
  prompt: 'Use the target form.',
  question_type: 'grammar',
  comments: [{ quote: 'She go.', explanation: 'Use agreement.' }],
};

const longWritingExerciseRequest = {
  topic: 'education',
  writing_task: 2,
  errors: [
    {
      criterion: 'grammatical_range_accuracy',
      error_code: 'GRA01',
      prompt: 'Use the target form.',
      question_type: 'grammar',
      comments: [{ quote: 'She go.', explanation: 'Use agreement.' }],
    },
    {
      criterion: 'coherence_cohesion',
      error_code: 'CC01',
      prompt: 'Connect the ideas.',
      question_type: 'cohesion',
      comments: [{ quote: 'Also,', explanation: 'Link the clauses.' }],
    },
  ],
};

const microGradeRequest = {
  exercise_type: 'short_writing',
  instruction: 'Write one sentence.',
  question_no: 1,
  question_text: 'Use a conjunction.',
  question_image: null,
  hint: [],
  sample_answer: 'I stayed home because it rained.',
  ai_grading_rubric: 'Uses a correct conjunction.',
  user_answer: 'I stayed home because it rained.',
};

/**
 * The known-good order, written out literally rather than derived from the
 * declarations. This is deliberate: if the executing chain were compared against
 * the (mutable) declaration, reordering the declaration would still match
 * itself and pass, so "moving a step fails verification" would be false.
 * ADR-0018 requires quota to be read before concurrency admission; the retry
 * budget also precedes quota so its refusal takes priority over a replay; these
 * checks and concurrency admission now run inside GradedPipelineEngine.
 */
// Only a deadline to fail fast: a request blocked behind the hanging provider
// would otherwise wait out the 30 s provider deadline. It is far above any
// runner slowdown, so it never decides the outcome of a healthy run.
const BLOCKED_AFTER_MS = 5_000;

async function completesWhileSpeakingHangs<T>(work: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const blocked = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(
      () => reject(new Error('blocked while AI Speaking hangs')),
      BLOCKED_AFTER_MS,
    );
  });
  try {
    return await Promise.race([work, blocked]); // real-timer-ok: bounds a request that may hang
  } finally {
    clearTimeout(timer);
  }
}

const EXPECTED_ORDER = [
  'ApiKeyGuard',
  'UserIdentityGuard',
  'GradedAdmission',
  'ConcurrencyPermit',
] as const;

describe('graded request chain', () => {
  let app: NestFastifyApplication;
  let mockAgent: MockAgent;
  let authState: InMemoryAuthState;
  const executed: string[] = [];
  const retryBudgetCounts = new Map<
    string,
    { readonly firstAttempts: number; repeats: number }
  >();

  beforeAll(async () => {
    useTestRuntimeConfiguration({
      AIHUB_ALLOW_UNAUTHENTICATED_DEV: 'true',
      DOWNSTREAM_AI_WRITING_TOKEN: 'writing-token',
      DOWNSTREAM_AI_WRITING_URL: 'https://ai-writing.test',
      DOWNSTREAM_AI_SPEAKING_TOKEN: 'speaking-token',
      DOWNSTREAM_AI_SPEAKING_URL: 'https://ai-speaking.test',
    });

    // Record the real authentication guards; admission and concurrency are
    // observed at their application ports below.
    for (const guard of GRADED_REQUEST_GUARDS) {
      const original = guard.prototype.canActivate;
      jest
        .spyOn(guard.prototype, 'canActivate')
        .mockImplementation(async function (this: unknown, context) {
          executed.push(guard.name);
          return original.call(this, context);
        });
    }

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
      .reply(200, fixture('grade-task1.response.json'))
      .persist();
    mockAgent
      .get('https://ai-speaking.test')
      .intercept({ method: 'POST', path: '/simulate-provider-hang' })
      .reply(200, {})
      .delay(30_000)
      .persist();

    authState = createInMemoryAuthState();
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(USER_ACCOUNT_REPOSITORY)
      .useValue(new InMemoryUserAccountAdapter(authState))
      .overrideProvider(PASSWORD_HASHER)
      .useValue(new HasherFake())
      .overrideProvider(AUTH_RATE_LIMITER)
      .useValue(new LimiterFake())
      .overrideProvider(REFRESH_SESSION_REPOSITORY)
      .useValue(new InMemoryRefreshSessionAdapter(authState))
      .overrideProvider(USER_ACCESS_TOKEN_ISSUER)
      .useValue(new AccessTokenIssuerFake())
      .overrideProvider(REFRESH_TOKEN_ISSUER)
      .useValue(new RefreshTokenIssuerFake())
      .overrideProvider(AUTH_MFA_SERVICE)
      .useValue(new MfaFake())
      .overrideProvider(DownstreamHttpClient)
      .useValue(
        new DownstreamHttpClient(
          {
            'ai-writing': 'https://ai-writing.test',
            'ai-speaking': 'https://ai-speaking.test',
          },
          mockAgent,
        ),
      )
      .overrideProvider(IDEMPOTENCY_REPOSITORY)
      .useValue(new InMemoryIdempotencyRepository())
      .overrideProvider(DISPATCH_ATTEMPT_RECORD)
      .useValue(noOpDispatchAttemptRecord)
      .overrideProvider(OPERATION_SUSPENSION)
      .useValue({ isSuspended: async () => false })
      .overrideProvider(WEB_SESSION_CLIENT_SECRET)
      .useValue({ resolve: () => 'test-bff-client-secret' })
      .overrideProvider(GRADED_ADMISSION)
      .useValue({
        consume: async (
          request: GradedAdmissionRequest,
        ): Promise<GradedAdmissionDecision> => {
          executed.push('GradedAdmission');
          const key = request.idempotencyKey;
          if (key !== undefined) {
            const state = retryBudgetCounts.get(key);
            if (state === undefined) {
              retryBudgetCounts.set(key, { firstAttempts: 1, repeats: 0 });
            } else if (state.repeats >= 1) {
              return { stage: 'retry_budget', retryAfterMs: 60_000 };
            } else {
              state.repeats += 1;
            }
          }
          return { stage: 'admitted' };
        },
      })
      .overrideProvider(CONCURRENCY_LIMITER)
      .useValue({
        acquire: async () => {
          executed.push('ConcurrencyPermit');
          return {
            allowed: true,
            lease: { release: async () => undefined },
          };
        },
      })
      .compile();

    app = moduleRef.createNestApplication<NestFastifyApplication>(
      new FastifyAdapter({ genReqId: () => generateRequestId() }),
    );
    const fastify = app.getHttpAdapter().getInstance();
    await Reflect.apply(fastify.register, fastify, [fastifyCookie]);
    registerRequestLifecycle(fastify);
    await app.init();
    await fastify.ready();
  });

  afterAll(async () => {
    jest.restoreAllMocks();
    await app.close();
  });

  beforeEach(() => {
    executed.length = 0;
    retryBudgetCounts.clear();
    authState.reset();
  });

  it('runs every declared step in the declared order on a real request', async () => {
    const response = await app.inject({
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
    expect(executed).toEqual([...EXPECTED_ORDER]);
  });

  it('lets a client correct one invalid body within the low-volume retry allowance', async () => {
    const idempotencyKey = 'body-correction-retry-budget';
    const validPayload = {
      question: task1Request.question,
      chart_type: task1Request.topic,
      essay: task1Request.essay,
      image_url: task1Request.url,
    };
    const invalid = await app.inject({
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

    const corrected = await app.inject({
      method: 'POST',
      url: '/v1/ielts/writing/task1/grade',
      headers: { 'idempotency-key': idempotencyKey },
      payload: validPayload,
    });

    expect(corrected.statusCode).toBe(200);
    const limited = await app.inject({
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
    const client = app.get(DownstreamHttpClient);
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
      seedAccount(authState, {
        userId: 'usr_01J00000000000000000000000',
        email: 'student@example.test',
        username: 'student',
        passwordHash: 'stored-password-hash',
      });
      // real-timer-ok: the real HTTP request must race the hanging provider
      const auth = await completesWhileSpeakingHangs(
        app.inject({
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
        app.inject({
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
    const response = await app.inject({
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
    expect(executed).toEqual([...EXPECTED_ORDER]);
  });

  it('creates a practice-session exercise and replays it only for the same session', async () => {
    const provider = fixture('micro-session-v3-gap-filling.response.json');
    const interceptor = mockAgent.get('https://ai-writing.test').intercept({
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

    const first = await app.inject(request);
    expect(first.statusCode).toBe(200);
    expect(first.json()).toMatchObject({
      data: { planned_types: provider['planned_types'] },
    });
    const { data } = first.json<{ data: unknown }>();
    expect(data).not.toHaveProperty('usage');

    const replay = await app.inject(request);
    expect(replay.headers['idempotent-replay']).toBe('true');
    expect(replay.json<{ data: unknown }>().data).toEqual(data);
    expect(replay.json()).not.toHaveProperty('end_user_id');

    retryBudgetCounts.clear(); // Exercise the conflict in a new retry-budget window.
    const otherSession = await app.inject({
      ...request,
      url: request.url.replaceAll('1111', '2222'),
    });
    expect(otherSession.statusCode).toBe(409);
    expect(otherSession.json()).toMatchObject({
      error: { code: 'IDEMPOTENCY_CONFLICT' },
    });
  });

  it('maps a provider exercise refusal to a sanitized public error', async () => {
    mockAgent
      .get('https://ai-writing.test')
      .intercept({ method: 'POST', path: '/v2/create-micro-exercise' })
      .reply(400, fixture('micro-invalid-error-code.response.json'));

    const response = await app.inject({
      method: 'POST',
      url: '/v2/ielts/writing/micro-exercises',
      headers: { 'idempotency-key': 'exercise-provider-refusal' },
      payload: microExerciseRequest,
    });

    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({
      error: {
        code: 'INVALID_REQUEST',
        message: 'Writing exercise request was refused by the AI service',
        retryable: false,
      },
    });
    expect(response.body).not.toContain('Dữ liệu yêu cầu');
    expect(response.body).not.toContain('provider-added-code');
  });

  it.each([
    [403, 'forbidden', 404, 'NOT_FOUND'],
    [409, 'conflict', 409, 'WRITING_SESSION_CONFLICT'],
    [502, 'bad_gateway', 502, 'AI_SERVICE_ERROR'],
    [504, 'gateway_timeout', 504, 'AI_SERVICE_TIMEOUT'],
  ] as const)(
    'sanitizes practice-session provider status %i (%s)',
    async (status, errorCode, expectedStatus, expectedCode) => {
      mockAgent
        .get('https://ai-writing.test')
        .intercept({ method: 'POST', path: '/v3/create-micro-exercise' })
        .reply(status, {
          success: false,
          error_code: errorCode,
          details: 'private provider detail',
        });

      const response = await app.inject({
        method: 'POST',
        url: '/v2/ielts/writing/practice-sessions/11111111-1111-4111-8111-111111111111/micro-exercises',
        headers: { 'idempotency-key': `practice-session-failure-${status}` },
        payload: {
          exercise_index: 2,
          topic: 'Environment',
          writing_task: 2,
          criterion: 'coherence_cohesion',
          error_code: 'CC03',
        },
      });
      expect(response.statusCode).toBe(expectedStatus);
      expect(response.json()).toMatchObject({ error: { code: expectedCode } });
      expect(response.body).not.toContain('private provider detail');
    },
  );

  it('maps provider failures on every exercise route to sanitized public errors', async () => {
    const routes = [
      {
        key: 'micro',
        publicPath: '/v2/ielts/writing/micro-exercises',
        providerPath: '/v2/create-micro-exercise',
        payload: microExerciseRequest,
      },
      {
        key: 'long-writing',
        publicPath: '/v2/ielts/writing/long-writing-exercises',
        providerPath: '/v2/create-longwriting-exercise',
        payload: longWritingExerciseRequest,
      },
      {
        key: 'micro-grade',
        publicPath: '/v2/ielts/writing/micro-exercises/grade',
        providerPath: '/v2/grading-micro-exercise',
        payload: microGradeRequest,
      },
    ] as const;
    const failures = [
      {
        fixture: 'provider-error-rate-limited.sample.json',
        status: 503,
        code: 'AI_SERVICE_THROTTLED',
        providerMessage: 'Too many requests. Please wait before retrying.',
        retryAfter: '30',
      },
      {
        fixture: 'provider-error-internal-error.sample.json',
        status: 502,
        code: 'AI_SERVICE_ERROR',
        providerMessage:
          'Failed to communicate with OpenRouter upstream LLM provider.',
        retryAfter: undefined,
      },
      {
        fixture: 'provider-error-timeout.sample.json',
        status: 504,
        code: 'AI_SERVICE_TIMEOUT',
        providerMessage:
          'Operation timed out after 60 seconds. Please try again.',
        retryAfter: undefined,
      },
    ] as const;

    let requestNumber = 0;
    for (const route of routes) {
      for (const failure of failures) {
        const sample = providerFailureSample(failure.fixture);
        mockAgent
          .get('https://ai-writing.test')
          .intercept({ method: 'POST', path: route.providerPath })
          .reply(sample.status, sample.body, { headers: sample.headers });

        const response = await app.inject({
          method: 'POST',
          url: route.publicPath,
          headers: { 'idempotency-key': `exercise-error-${requestNumber}` },
          payload: route.payload,
        });

        expect(response.statusCode).toBe(failure.status);
        expect(response.json()).toMatchObject({
          error: { code: failure.code, retryable: true },
        });
        expect(response.body).not.toContain(failure.providerMessage);
        expect(response.headers['retry-after']).toBe(failure.retryAfter);
        requestNumber += 1;
      }
    }
  });

  it('returns the public timeout error when exercise creation exceeds its deadline', async () => {
    const operation = OPERATION_CATALOG['writing.v2.micro-exercises.create'];
    const timeoutDescriptor = Object.getOwnPropertyDescriptor(
      operation,
      'timeoutMs',
    );
    if (timeoutDescriptor === undefined) {
      throw new Error('exercise operation has no timeout configuration');
    }
    Object.defineProperty(operation, 'timeoutMs', {
      ...timeoutDescriptor,
      value: 1_000,
    });

    try {
      mockAgent
        .get('https://ai-writing.test')
        .intercept({ method: 'POST', path: '/v2/create-micro-exercise' })
        .reply(200, fixture('micro-annotation.response.json'))
        .delay(5_000);
      const response = await app.inject({
        method: 'POST',
        url: '/v2/ielts/writing/micro-exercises',
        headers: { 'idempotency-key': 'exercise-provider-timeout' },
        payload: microExerciseRequest,
      });

      expect(response.statusCode).toBe(504);
      expect(response.json()).toMatchObject({
        error: { code: 'AI_SERVICE_TIMEOUT', retryable: true },
      });
    } finally {
      Object.defineProperty(operation, 'timeoutMs', timeoutDescriptor);
    }
  });

  it('returns a short retry hint on the public route while a half-open probe is running', async () => {
    const breakers = app.get(DownstreamCircuitBreakers);
    const operation = 'writing.task1.grade';
    const failure = new AppError({
      code: 'AI_SERVICE_UNAVAILABLE',
      message: 'unavailable',
      retryable: true,
    });
    jest.useFakeTimers();
    try {
      for (let index = 0; index < 20; index += 1) {
        await breakers
          .execute(operation, async () => {
            throw failure;
          })
          .catch(() => undefined);
      }
      await jest.advanceTimersByTimeAsync(30_000);
    } finally {
      jest.useRealTimers();
    }

    const { promise, resolve } =
      Promise.withResolvers<InternalAIServiceResponse<unknown>>();
    const probe = breakers.execute(operation, () => promise);
    try {
      const response = await app.inject({
        method: 'POST',
        url: '/v1/ielts/writing/task1/grade',
        headers: { 'idempotency-key': 'half-open-probe-in-flight' },
        payload: {
          question: task1Request.question,
          chart_type: task1Request.topic,
          essay: task1Request.essay,
          image_url: task1Request.url,
        },
      });

      expect(response.statusCode).toBe(503);
      const { error } = response.json<ErrorEnvelope>();
      expect(error).toMatchObject({
        code: 'AI_SERVICE_UNAVAILABLE',
        retryable: true,
      });
      const hint = error.retry_after_ms ?? 0;
      expect(hint).toBeGreaterThanOrEqual(1_000);
      expect(hint).toBeLessThan(2_000);
      expect(response.headers['retry-after']).toBe(
        String(Math.ceil(hint / 1_000)),
      );
    } finally {
      resolve({ status: 200, headers: {}, body: {} });
      await probe;
    }
  });

  it('declares the chain in exactly the order the real chain runs', () => {
    // Both expectations are literal, not derived from EXPECTED_ORDER: deriving
    // them would make the declaration check compare against itself, which is
    // the tautology this file exists to prevent.
    expect(GRADED_REQUEST_GUARDS.map((guard) => guard.name)).toEqual([
      'ApiKeyGuard',
      'UserIdentityGuard',
    ]);
    expect(GRADED_REQUEST_INTERCEPTORS.map((i) => i.name)).toEqual([
      'SuccessEnvelopeInterceptor',
    ]);
  });

  it('wires every graded route to the declared chain, not a private copy', () => {
    for (const controller of [
      WritingExerciseController,
      WritingGradingController,
      WritingV2GradingController,
      SpeakingGradingController,
      SpeakingV2Controller,
    ]) {
      expect(Reflect.getMetadata(GUARDS_METADATA, controller)).toEqual([
        ...GRADED_REQUEST_GUARDS,
      ]);
      expect(Reflect.getMetadata(INTERCEPTORS_METADATA, controller)).toEqual([
        ...GRADED_REQUEST_INTERCEPTORS,
      ]);
    }
  });

  it('serves exactly the declared graded operations from routes that use the chain', () => {
    const served = [
      ...operationsServedBy(WritingExerciseController),
      ...operationsServedBy(WritingGradingController),
      ...operationsServedBy(WritingV2GradingController),
      ...operationsServedBy(SpeakingGradingController),
      ...operationsServedBy(SpeakingV2Controller),
    ].sort();
    // Reads the real @RequireOperation from both controllers rather than
    // restating a literal, so a graded operation added to (or dropped from) a
    // controller without updating GRADED_REQUEST_OPERATIONS fails here.
    expect(served).toEqual([...GRADED_REQUEST_OPERATIONS].sort());
  });
});
