import { Value } from '@sinclair/typebox/value';

import {
  type GradeMicroExerciseRequest,
  MicroExerciseGradeResponseSchema,
} from '@/contracts/writing/v2/exercises';
import {
  IDENTITY_HEADERS,
  context,
  exerciseAdapters,
  fixtureRecord,
  providerErrorSample,
  providerResponse,
} from '../../../test/support/writing/writing-micro-exercises.adapters.spec-support';
import {
  createLongWritingExerciseAdapter,
  createMicroExerciseAdapter,
  gradeMicroExerciseAdapter,
} from './writing-micro-exercises.adapters';

describe('gradeMicroExerciseAdapter', () => {
  it.each([
    ['short_writing', 'micro-grade-short-writing'],
    ['long_writing', 'micro-grade-long-writing'],
  ] as const)(
    'posts captured %s fields without the local type field',
    (type, name) => {
      const input = {
        ...fixtureRecord(`${name}.request.json`),
        exercise_type: type,
      } as unknown as GradeMicroExerciseRequest;
      const request = gradeMicroExerciseAdapter.buildRequest(input, context);

      expect(request).toEqual({
        method: 'POST',
        path: '/v2/grading-micro-exercise',
        headers: IDENTITY_HEADERS,
        body: fixtureRecord(`${name}.request.json`),
        contentType: 'application/json',
      });
    },
  );

  it.each(['short', 'long'])(
    'parses captured %s-writing grade output',
    (type) => {
      const result = gradeMicroExerciseAdapter.parseResponse(
        providerResponse(`micro-grade-${type}-writing.response.json`),
      );

      expect(Value.Check(MicroExerciseGradeResponseSchema, result)).toBe(true);
      expect(Object.keys(result).sort()).toEqual(['comment', 'score']);
    },
  );
});

describe('provider-confirmed Writing exercise failures', () => {
  it.each(exerciseAdapters)(
    'maps the provider timeout to AI_SERVICE_TIMEOUT for %s',
    (_operation, adapter) => {
      const sample = providerErrorSample('provider-error-timeout.sample.json');

      expect(adapter.parseError?.(sample.status, sample.body)).toEqual({
        code: 'AI_SERVICE_TIMEOUT',
        message: 'AI service request timed out',
        retryable: true,
      });
    },
  );

  it.each([
    ['throttling', 'provider-error-rate-limited.sample.json'],
    ['internal failure', 'provider-error-internal-error.sample.json'],
  ])('leaves provider %s to the shared status mapping', (_kind, name) => {
    const sample = providerErrorSample(name);

    for (const [, adapter] of exerciseAdapters) {
      expect(adapter.parseError?.(sample.status, sample.body)).toBeUndefined();
    }
  });
});

describe('provider-confirmed soft-failure fallbacks', () => {
  it.each([
    [
      'empty micro exercise',
      createMicroExerciseAdapter,
      'micro-annotation-empty.response.json',
    ],
    [
      'empty long-writing exercise',
      createLongWritingExerciseAdapter,
      'provider-fallback-longwriting.response.json',
    ],
    [
      'empty micro grade',
      gradeMicroExerciseAdapter,
      'provider-fallback-micro-grade.response.json',
    ],
  ] as const)(
    '%s is rejected as a provider contract violation',
    (_kind, adapter, name) => {
      let error: unknown;
      try {
        adapter.parseResponse(providerResponse(name));
      } catch (caught) {
        error = caught;
      }

      expect(error).toMatchObject({ code: 'AI_SERVICE_CONTRACT_VIOLATION' });
      if (!(error instanceof Error)) {
        throw new Error('expected a contract violation error');
      }
      expect(error.message).not.toContain('Lỗi parse JSON');
    },
  );
});

describe('gradeMicroExerciseAdapter soft-fail fields', () => {
  const captured = fixtureRecord('micro-grade-short-writing.response.json');
  const data = captured['data'] as Record<string, unknown>;

  it.each([
    ['an empty comment', { ...data, comment: '' }],
    ['a score of 11', { ...data, score: 11 }],
  ])('rejects %s as a contract violation', (_kind, gradeData) => {
    let error: unknown;
    try {
      gradeMicroExerciseAdapter.parseResponse({
        status: 200,
        headers: {},
        body: { success: true, data: gradeData },
      });
    } catch (caught) {
      error = caught;
    }

    expect(error).toMatchObject({ code: 'AI_SERVICE_CONTRACT_VIOLATION' });
  });

  it('accepts the captured grade unchanged', () => {
    expect(
      gradeMicroExerciseAdapter.parseResponse({
        status: 200,
        headers: {},
        body: captured,
      }),
    ).toEqual(data);
  });
});
