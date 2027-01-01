import { createHash } from 'node:crypto';

import { Value } from '@sinclair/typebox/value';

import {
  type CreateLongWritingExerciseRequest,
  LongWritingExerciseResponseSchema,
  MicroExerciseResponseSchema,
} from '@/contracts/writing/v2/exercises';
import {
  type CapturedLongRequest,
  IDENTITY_HEADERS,
  context,
  fixture,
  fixtureRecord,
  microInput,
  providerResponse,
  responseWithAnswerKey,
  responseWithGradeCriticalField,
} from '../../../test/support/writing/writing-micro-exercises.adapters.spec-support';
import {
  createLongWritingExerciseAdapter,
  createMicroExerciseAdapter,
  createRetainedStandaloneMicroExerciseAdapter,
} from './writing-micro-exercises.adapters';

describe('createMicroExerciseAdapter', () => {
  it.each([
    'micro-multiple_choice_single.request.json',
    'micro-multiple_choice_multiple.request.json',
    'micro-choose_from_list.request.json',
    'micro-gap_filling.request.json',
    'micro-annotation.request.json',
    'micro-reorder.request.json',
    'micro-short_writing.request.json',
  ])('maps public fields to the captured provider request %s', (name) => {
    const input = microInput(name);
    const request = createMicroExerciseAdapter.buildRequest(input, context);

    expect(request).toEqual({
      method: 'POST',
      path: '/v2/create-micro-exercise',
      headers: IDENTITY_HEADERS,
      body: fixtureRecord(name),
      contentType: 'application/json',
    });
  });

  it('does not forward v3-only fields to the standalone provider route', () => {
    const name = 'micro-short_writing.request.json';
    const input = {
      ...microInput(name),
      exercise_index: 1,
      reference: {
        prompt: 'Write about education.',
        question_type: 'essay',
        comments: [{ quote: 'went', explanation: 'Use present tense.' }],
      },
    };
    const request = createMicroExerciseAdapter.buildRequest(input, context);

    expect(request.body).toEqual(fixtureRecord(name));
  });

  it('maps grammatical_range_accuracy and omits a null exercise type', () => {
    const input = microInput('micro-short_writing.request.json');
    const request = createMicroExerciseAdapter.buildRequest(
      { ...input, exercise_type: null },
      context,
    );
    const body = request.body as Record<string, unknown>;

    expect(body['criterion']).toBe('grammar_range_accuracy');
    expect(body).not.toHaveProperty('exercise_type');
  });

  it.each([
    ['multiple_choice_single', 'micro-multiple_choice_single.response.json'],
    [
      'multiple_choice_multiple',
      'micro-multiple_choice_multiple.response.json',
    ],
    ['choose_from_list', 'micro-choose_from_list.response.json'],
    ['gap_filling', 'micro-gap_filling.response.json'],
    ['annotation', 'micro-annotation.response.json'],
    ['reorder', 'micro-reorder.response.json'],
    ['short_writing', 'micro-short_writing.response.json'],
  ])('parses the captured %s response into the public schema', (type, name) => {
    const result = createMicroExerciseAdapter.parseResponse(
      providerResponse(name),
    );

    expect(Value.Check(MicroExerciseResponseSchema, result)).toBe(true);
    expect(result.meta.type).toBe(type);
    expect(JSON.stringify(result)).not.toMatch(/"(usage|metrics|message)"/);
  });

  describe('explicit exercise type (#2184)', () => {
    const TYPES = [
      'multiple_choice_single',
      'multiple_choice_multiple',
      'choose_from_list',
      'gap_filling',
      'annotation',
      'reorder',
      'short_writing',
    ] as const;

    it.each(TYPES)(
      'accepts a %s response for its own explicit type',
      (type) => {
        const input = microInput(`micro-${type}.request.json`);
        expect(input.exercise_type).toBe(type);

        const result = createMicroExerciseAdapter.parseResponse(
          providerResponse(`micro-${type}.response.json`),
          input,
        );

        expect(result.meta.type).toBe(type);
      },
    );

    it.each(TYPES.filter((type) => type !== 'short_writing'))(
      'rejects a %s response to an explicit short_writing request',
      (type) => {
        expect(() =>
          createMicroExerciseAdapter.parseResponse(
            providerResponse(`micro-${type}.response.json`),
            microInput('micro-short_writing.request.json'),
          ),
        ).toThrow('AI service returned an unexpected response shape');
      },
    );

    it.each(TYPES)(
      'lets the provider choose %s when the type is null or omitted',
      (type) => {
        const { exercise_type: _omitted, ...omitted } = microInput(
          'micro-short_writing.request.json',
        );
        for (const input of [{ ...omitted, exercise_type: null }, omitted]) {
          const result = createMicroExerciseAdapter.parseResponse(
            providerResponse(`micro-${type}.response.json`),
            input,
          );
          expect(result.meta.type).toBe(type);
        }
      },
    );
  });

  it.each([
    ['micro-multiple_choice_single.response.json', 0, 'E'],
    ['micro-multiple_choice_single.response.json', 0, 'a'],
    ['micro-multiple_choice_single.response.json', 0, ''],
    ['micro-multiple_choice_single.response.json', 9, 'E'],
    ['micro-multiple_choice_multiple.response.json', 0, ['E']],
    ['micro-multiple_choice_multiple.response.json', 0, ['A', 'E']],
    ['micro-multiple_choice_multiple.response.json', 9, ['a']],
    ['micro-multiple_choice_multiple.response.json', 0, ['']],
    ['micro-choose_from_list.response.json', 0, 'not-in-options'],
    ['micro-choose_from_list.response.json', 9, 'not-in-options'],
    ['micro-choose_from_list.response.json', 0, ''],
    ['micro-choose_from_list.response.json', 0, 42],
  ])('rejects an off-option answer key in %s row %i', (name, rowIndex, key) => {
    expect(() =>
      createMicroExerciseAdapter.parseResponse({
        status: 200,
        headers: {},
        body: responseWithAnswerKey(name, rowIndex, key),
      }),
    ).toThrow('AI service returned an unexpected response shape');
  });

  it.each([
    ['instruction', 0, ''],
    ['instruction', 0, '\u0007\u200e'],
    ['question_text', 0, ''],
    ['question_text', 2, ''],
    ['sample_answer', 0, ''],
    ['sample_answer', 2, ''],
    ['ai_grading_rubric', 0, ''],
    ['ai_grading_rubric', 2, ''],
    ['ai_grading_rubric', 0, '\u0007\u200e'],
  ] as const)(
    'rejects an empty grade-critical %s in row %i of a short-writing response',
    (field, rowIndex, value) => {
      expect(() =>
        createMicroExerciseAdapter.parseResponse({
          status: 200,
          headers: {},
          body: responseWithGradeCriticalField(
            'micro-short_writing.response.json',
            rowIndex,
            field,
            value,
          ),
        }),
      ).toThrow('AI service returned an unexpected response shape');
    },
  );

  it('rejects a declared question count that does not match the rows', () => {
    const response = responseWithAnswerKey(
      'micro-choose_from_list.response.json',
      0,
      'is increasing',
    );
    const data = response['data'] as Record<string, unknown>;
    data['meta'] = {
      ...(data['meta'] as Record<string, unknown>),
      number_of_questions: 9,
    };

    expect(() =>
      createMicroExerciseAdapter.parseResponse({
        status: 200,
        headers: {},
        body: response,
      }),
    ).toThrow('AI service returned an unexpected response shape');
  });

  it('removes provider-only additions from the public response', () => {
    const response = fixtureRecord('micro-gap_filling.response.json');
    const data = response['data'] as Record<string, unknown>;
    const meta = data['meta'] as Record<string, unknown>;
    const sanitized = createMicroExerciseAdapter.parseResponse({
      status: 200,
      headers: {},
      body: {
        ...response,
        data: {
          ...data,
          provider_private: 'discard',
          meta: { ...meta, provider_private: 'discard' },
          exercise: (data['exercise'] as Record<string, unknown>[]).map(
            (row) => ({
              ...row,
              provider_private: 'discard',
            }),
          ),
        },
      },
    });

    expect(sanitized).not.toHaveProperty('provider_private');
    expect(sanitized.meta).not.toHaveProperty('provider_private');
    expect(sanitized.exercise[0]).not.toHaveProperty('provider_private');
  });

  it('maps the captured invalid_request response to a safe public error', () => {
    expect(
      createMicroExerciseAdapter.parseError?.(
        400,
        fixture('micro-invalid-error-code.response.json'),
      ),
    ).toMatchObject({ code: 'INVALID_REQUEST', retryable: false });
  });
});

describe('createRetainedStandaloneMicroExerciseAdapter', () => {
  const input = {
    ...microInput('micro-short_writing.request.json'),
    exercise_type: 'short_writing' as const,
  };

  it('uses the typed retained route and the existing provider request', () => {
    expect(
      createRetainedStandaloneMicroExerciseAdapter.buildRequest(input, context),
    ).toEqual({
      method: 'POST',
      path: '/v2/create-micro-exercise',
      headers: IDENTITY_HEADERS,
      body: fixtureRecord('micro-short_writing.request.json'),
      contentType: 'application/json',
    });
  });

  it('validates the explicitly selected provider response', () => {
    const response = createRetainedStandaloneMicroExerciseAdapter.parseResponse(
      providerResponse('micro-short_writing.response.json'),
      input,
    );
    expect(response.meta.type).toBe('short_writing');
    expect(response).not.toHaveProperty('planned_types');
  });

  it.each([
    ['gap_filling', 'micro-gap_filling.response.json', 0, []],
    ['annotation', 'micro-annotation.response.json', 9, []],
    ['reorder', 'micro-reorder.response.json', 0, 'A-A'],
  ] as const)(
    'rejects a retained %s response with an unusable answer key',
    (type, name, rowIndex, key) => {
      expect(() =>
        createRetainedStandaloneMicroExerciseAdapter.parseResponse(
          {
            status: 200,
            headers: {},
            body: responseWithAnswerKey(name, rowIndex, key),
          },
          {
            ...microInput(name.replace('.response.json', '.request.json')),
            exercise_type: type,
          },
        ),
      ).toThrow('AI service returned an unexpected response shape');
    },
  );
});

describe('createLongWritingExerciseAdapter', () => {
  it('maps each selected error to a numbered provider reference', () => {
    const captured = fixtureRecord(
      'longwriting.request.json',
    ) as unknown as CapturedLongRequest;
    const input: CreateLongWritingExerciseRequest = {
      topic: captured.topic,
      writing_task: captured.writing_task,
      errors: captured.errors.map((error) => {
        const reference = error.references?.[0];
        if (reference === undefined)
          throw new Error('fixture has no reference');
        return {
          criterion:
            error.criterion === 'grammar_range_accuracy'
              ? 'grammatical_range_accuracy'
              : (error.criterion as CreateLongWritingExerciseRequest['errors'][number]['criterion']),
          error_code: error.error_code,
          prompt: reference.question.prompt,
          question_type: reference.question.question_type,
          image_url: reference.question.image,
          comments: reference.comments.map(({ quote, explanation }) => ({
            quote,
            explanation,
          })),
        };
      }),
    };

    const request = createLongWritingExerciseAdapter.buildRequest(input, {
      ...context,
      environment: 'sandbox',
      idempotencyKey: 'stable-long-writing-key',
    });
    expect(request).toEqual({
      method: 'POST',
      path: '/v2/create-longwriting-exercise',
      headers: {
        ...IDENTITY_HEADERS,
        'idempotency-key': createHash('sha256')
          .update(
            JSON.stringify([
              'sandbox',
              context.organizationId,
              context.userId,
              'stable-long-writing-key',
            ]),
          )
          .digest('hex'),
      },
      body: fixtureRecord('longwriting.request.json'),
      contentType: 'application/json',
    });
    expect(
      createLongWritingExerciseAdapter.buildRequest(input, {
        ...context,
        environment: 'sandbox',
        idempotencyKey: 'stable-long-writing-key',
      }).headers,
    ).toEqual(request.headers);
    const otherEnvironment = createLongWritingExerciseAdapter.buildRequest(
      input,
      {
        ...context,
        environment: 'production',
        idempotencyKey: 'stable-long-writing-key',
      },
    );
    expect(otherEnvironment.headers?.['idempotency-key']).not.toBe(
      request.headers?.['idempotency-key'],
    );
    expect(request.headers?.['idempotency-key']).not.toBe(
      'stable-long-writing-key',
    );
    for (const field of ['environment', 'organizationId', 'userId'] as const) {
      expect(() =>
        createLongWritingExerciseAdapter.buildRequest(input, {
          ...context,
          environment: 'sandbox',
          [field]: undefined,
          idempotencyKey: 'stable-long-writing-key',
        }),
      ).toThrow(/incomplete|required/);
    }
  });

  it('parses the captured long-writing response and omits provider telemetry', () => {
    const result = createLongWritingExerciseAdapter.parseResponse(
      providerResponse('longwriting.response.json'),
    );

    expect(Value.Check(LongWritingExerciseResponseSchema, result)).toBe(true);
    expect(result.meta.type).toBe('long_writing');
    expect(JSON.stringify(result)).not.toMatch(/"(usage|metrics|message)"/);
  });

  it.each([
    ['instruction', 0, ''],
    ['question_text', 0, ''],
    ['sample_answer', 0, ''],
    ['ai_grading_rubric', 0, ''],
    ['ai_grading_rubric', 0, '\u0007\u200e'],
  ] as const)(
    'rejects an empty grade-critical %s in a long-writing response',
    (field, rowIndex, value) => {
      expect(() =>
        createLongWritingExerciseAdapter.parseResponse({
          status: 200,
          headers: {},
          body: responseWithGradeCriticalField(
            'longwriting.response.json',
            rowIndex,
            field,
            value,
          ),
        }),
      ).toThrow('AI service returned an unexpected response shape');
    },
  );
});
