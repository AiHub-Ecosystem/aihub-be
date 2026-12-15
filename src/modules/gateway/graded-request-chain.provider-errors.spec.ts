import { OPERATION_CATALOG } from '@/catalog/operations/operation-catalog';
import { AppError } from '@/common/errors/app-error';
import type { ErrorEnvelope } from '@/common/errors/error-envelope';
import type { InternalAIServiceResponse } from '@/downstream/downstream.types';
import { DownstreamCircuitBreakers } from '@/modules/gateway/dispatch/infrastructure/protection/downstream-circuit-breakers';
import { SpeakingGradingController } from '@/modules/speaking/grading/presentation/speaking-grading.controller';
import { SpeakingV2Controller } from '@/modules/speaking/grading/presentation/speaking-v2.controller';
import {
  WritingExerciseController,
  WritingGradingController,
  WritingV2GradingController,
} from '@/modules/writing/public/grading';
import {
  GUARDS_METADATA,
  INTERCEPTORS_METADATA,
} from '@nestjs/common/constants';
import {
  GRADED_REQUEST_GUARDS,
  GRADED_REQUEST_INTERCEPTORS,
  GRADED_REQUEST_OPERATIONS,
} from '../../../test/support/gateway/cross-module-identity';
import {
  GradedRequestChainHarness,
  fixture,
  longWritingExerciseRequest,
  microExerciseRequest,
  microGradeRequest,
  operationsServedBy,
  providerFailureSample,
  task1Request,
} from '../../../test/support/gateway/graded-request-chain.spec-support';
import {
  responseWithAnswerKey,
  responseWithGradeCriticalField,
} from '../../../test/support/writing/writing-micro-exercises.adapters.spec-support';

describe('graded request chain', () => {
  const harness = new GradedRequestChainHarness();

  beforeAll(() => harness.init());

  afterAll(() => harness.close());

  beforeEach(() => harness.reset());
  it('maps a provider exercise refusal to a sanitized public error', async () => {
    harness.mockAgent
      .get('https://ai-writing.test')
      .intercept({ method: 'POST', path: '/v2/create-micro-exercise' })
      .reply(400, fixture('micro-invalid-error-code.response.json'));

    const response = await harness.app.inject({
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

  it('rejects a standalone answer key outside the options without storing a replay', async () => {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      harness.mockAgent
        .get('https://ai-writing.test')
        .intercept({ method: 'POST', path: '/v2/create-micro-exercise' })
        .reply(
          200,
          responseWithAnswerKey(
            'micro-multiple_choice_single.response.json',
            0,
            'E',
          ),
        );

      const response = await harness.app.inject({
        method: 'POST',
        url: '/v2/ielts/writing/micro-exercises',
        headers: { 'idempotency-key': 'off-option-standalone' },
        payload: microExerciseRequest,
      });

      expect(response.statusCode).toBe(502);
      expect(response.json()).toMatchObject({
        error: { code: 'AI_SERVICE_CONTRACT_VIOLATION', retryable: false },
      });
    }
  });

  it('rejects a practice answer key outside the options without storing a replay', async () => {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      harness.mockAgent
        .get('https://ai-writing.test')
        .intercept({ method: 'POST', path: '/v3/create-micro-exercise' })
        .reply(200, {
          ...responseWithAnswerKey(
            'micro-choose_from_list.response.json',
            9,
            'not-in-options',
          ),
          planned_types: ['choose_from_list', 'gap_filling', 'short_writing'],
        });

      const response = await harness.app.inject({
        method: 'POST',
        url: '/v2/ielts/writing/practice-sessions/33333333-3333-4333-8333-333333333333/micro-exercises',
        headers: { 'idempotency-key': 'off-option-practice' },
        payload: {
          exercise_index: 1,
          topic: 'Environment',
          writing_task: 2,
          criterion: 'coherence_cohesion',
          error_code: 'CC03',
        },
      });

      expect(response.statusCode).toBe(502);
      expect(response.json()).toMatchObject({
        error: { code: 'AI_SERVICE_CONTRACT_VIOLATION', retryable: false },
      });
    }
  });

  it('rejects a standalone short-writing exercise with an empty rubric without storing a replay', async () => {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      harness.mockAgent
        .get('https://ai-writing.test')
        .intercept({ method: 'POST', path: '/v2/create-micro-exercise' })
        .reply(
          200,
          responseWithGradeCriticalField(
            'micro-short_writing.response.json',
            0,
            'ai_grading_rubric',
            '',
          ),
        );

      const response = await harness.app.inject({
        method: 'POST',
        url: '/v2/ielts/writing/micro-exercises',
        headers: { 'idempotency-key': 'empty-rubric-standalone' },
        payload: microExerciseRequest,
      });

      expect(response.statusCode).toBe(502);
      expect(response.json()).toMatchObject({
        error: { code: 'AI_SERVICE_CONTRACT_VIOLATION', retryable: false },
      });
    }
  });

  it('rejects a practice short-writing exercise with an empty rubric without storing a replay', async () => {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      harness.mockAgent
        .get('https://ai-writing.test')
        .intercept({ method: 'POST', path: '/v3/create-micro-exercise' })
        .reply(200, {
          ...responseWithGradeCriticalField(
            'micro-short_writing.response.json',
            0,
            'ai_grading_rubric',
            '',
          ),
          planned_types: ['short_writing', 'gap_filling', 'reorder'],
        });

      const response = await harness.app.inject({
        method: 'POST',
        url: '/v2/ielts/writing/practice-sessions/33333333-3333-4333-8333-333333333333/micro-exercises',
        headers: { 'idempotency-key': 'empty-rubric-practice' },
        payload: {
          exercise_index: 1,
          topic: 'Environment',
          writing_task: 2,
          criterion: 'coherence_cohesion',
          error_code: 'CC03',
        },
      });

      expect(response.statusCode).toBe(502);
      expect(response.json()).toMatchObject({
        error: { code: 'AI_SERVICE_CONTRACT_VIOLATION', retryable: false },
      });
    }
  });

  it('rejects a long-writing exercise with an empty rubric without storing a replay', async () => {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      harness.mockAgent
        .get('https://ai-writing.test')
        .intercept({ method: 'POST', path: '/v2/create-longwriting-exercise' })
        .reply(
          200,
          responseWithGradeCriticalField(
            'longwriting.response.json',
            0,
            'ai_grading_rubric',
            '',
          ),
        );

      const response = await harness.app.inject({
        method: 'POST',
        url: '/v2/ielts/writing/long-writing-exercises',
        headers: { 'idempotency-key': 'empty-rubric-long-writing' },
        payload: longWritingExerciseRequest,
      });

      expect(response.statusCode).toBe(502);
      expect(response.json()).toMatchObject({
        error: { code: 'AI_SERVICE_CONTRACT_VIOLATION', retryable: false },
      });
    }
  });

  it.each([
    [403, 'forbidden', 404, 'NOT_FOUND'],
    [409, 'conflict', 409, 'WRITING_SESSION_CONFLICT'],
    [502, 'bad_gateway', 502, 'AI_SERVICE_ERROR'],
    [504, 'gateway_timeout', 504, 'AI_SERVICE_TIMEOUT'],
  ] as const)(
    'sanitizes practice-session provider status %i (%s)',
    async (status, errorCode, expectedStatus, expectedCode) => {
      harness.mockAgent
        .get('https://ai-writing.test')
        .intercept({ method: 'POST', path: '/v3/create-micro-exercise' })
        .reply(status, {
          success: false,
          error_code: errorCode,
          details: 'private provider detail',
        });

      const response = await harness.app.inject({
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
        harness.mockAgent
          .get('https://ai-writing.test')
          .intercept({ method: 'POST', path: route.providerPath })
          .reply(sample.status, sample.body, { headers: sample.headers });

        const response = await harness.app.inject({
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
      harness.mockAgent
        .get('https://ai-writing.test')
        .intercept({ method: 'POST', path: '/v2/create-micro-exercise' })
        .reply(200, fixture('micro-annotation.response.json'))
        .delay(5_000);
      const response = await harness.app.inject({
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
    const breakers = harness.app.get(DownstreamCircuitBreakers);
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
      const response = await harness.app.inject({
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
