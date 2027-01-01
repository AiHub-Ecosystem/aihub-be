import { isSubjectScopedReplay } from '@/catalog/subject-scoped-replay';
import { Value } from '@sinclair/typebox/value';

import { fixtureRecord } from '../../../../test/support/writing/writing-micro-exercises.adapters.spec-support';
import {
  CreateMicroExerciseRequestSchema,
  LongWritingExerciseResponseSchema,
  MICRO_EXERCISE_TYPES,
  MicroExerciseResponseSchema,
  PracticeAttemptResponseEnvelopeSchema,
  PracticeSessionExerciseResponseSchema,
  RetainedWritingExerciseResponseSchema,
  SubmitPracticeAttemptRequestSchema,
  WritingPracticeExercisePathSchema,
} from './exercises';
import {
  CreateRetainedStandaloneMicroExerciseRequestSchema,
  CreateRetainedStandaloneMicroExerciseResponseSchema,
  RetainedStandaloneMicroExerciseResponseSchema,
  StandaloneMicroExerciseResponseEnvelopeSchema,
} from './standalone-micro-exercise';

describe('LongWritingExerciseResponseSchema', () => {
  it('reads a create replay stored with or without a retained exercise id', () => {
    const data = fixtureRecord('longwriting.response.json')['data'] as {
      meta: Record<string, unknown>;
    };
    const retained = {
      ...data,
      meta: {
        ...data.meta,
        exercise_id: '55555555-5555-4555-8555-555555555555',
      },
    };

    expect(Value.Check(LongWritingExerciseResponseSchema, data)).toBe(true);
    expect(Value.Check(LongWritingExerciseResponseSchema, retained)).toBe(true);
    // The reader must also drop the End-User stamp such a replay carries.
    expect(
      isSubjectScopedReplay('writing.v2.long-writing-exercises.create'),
    ).toBe(true);
  });
});

describe('CreateMicroExerciseRequestSchema', () => {
  const standaloneRequest = {
    topic: 'Education',
    writing_task: 2,
    criterion: 'grammatical_range_accuracy',
    error_code: 'verb_tense',
    prompt: 'Write an essay about education.',
    question_type: 'essay',
    comments: [{ quote: 'went', explanation: 'Use present tense here.' }],
  };

  it('accepts standalone creation without a session_id', () => {
    expect(
      Value.Check(CreateMicroExerciseRequestSchema, standaloneRequest),
    ).toBe(true);
  });

  it('accepts the v3-only fields and still rejects unknown fields', () => {
    const withV3Fields = {
      ...standaloneRequest,
      exercise_index: 1,
      reference: {
        prompt: 'Write about education.',
        question_type: 'essay',
        comments: [{ quote: 'went', explanation: 'Use present tense.' }],
      },
    };
    expect(Value.Check(CreateMicroExerciseRequestSchema, withV3Fields)).toBe(
      true,
    );
    expect(
      Value.Check(CreateMicroExerciseRequestSchema, {
        ...withV3Fields,
        unexpected_field: true,
      }),
    ).toBe(false);
  });

  it('still requires the v2 reference fields at the top level', () => {
    expect(
      Value.Check(CreateMicroExerciseRequestSchema, {
        topic: standaloneRequest.topic,
        writing_task: standaloneRequest.writing_task,
        criterion: standaloneRequest.criterion,
        error_code: standaloneRequest.error_code,
        exercise_index: 1,
        reference: {
          prompt: standaloneRequest.prompt,
          question_type: standaloneRequest.question_type,
          comments: standaloneRequest.comments,
        },
      }),
    ).toBe(false);
  });

  it('rejects a session_id on standalone creation', () => {
    expect(
      Value.Check(CreateMicroExerciseRequestSchema, {
        ...standaloneRequest,
        session_id: '123e4567-e89b-42d3-a456-426614174000',
      }),
    ).toBe(false);
  });
});

function practiceData(exerciseId?: string) {
  const response = fixtureRecord('micro-gap_filling.response.json');
  const data = response['data'] as Record<string, unknown>;
  const meta = data['meta'] as Record<string, unknown>;
  return {
    ...data,
    meta: {
      ...meta,
      ...(exerciseId === undefined ? {} : { exercise_id: exerciseId }),
    },
    planned_types: ['choose_from_list', 'gap_filling', 'short_writing'],
  };
}

describe('CreateRetainedStandaloneMicroExerciseRequestSchema', () => {
  const request = {
    topic: 'Education',
    writing_task: 2,
    criterion: 'grammatical_range_accuracy',
    error_code: 'verb_tense',
    prompt: 'Write about education.',
    question_type: 'essay',
    comments: [{ quote: 'went', explanation: 'Use present tense.' }],
  };

  it.each(MICRO_EXERCISE_TYPES)(
    'requires and accepts the selected %s type',
    (exerciseType) => {
      expect(
        Value.Check(CreateRetainedStandaloneMicroExerciseRequestSchema, {
          ...request,
          exercise_type: exerciseType,
        }),
      ).toBe(true);
    },
  );

  it('rejects a missing or null exercise type', () => {
    expect(
      Value.Check(CreateRetainedStandaloneMicroExerciseRequestSchema, request),
    ).toBe(false);
    expect(
      Value.Check(CreateRetainedStandaloneMicroExerciseRequestSchema, {
        ...request,
        exercise_type: null,
      }),
    ).toBe(false);
  });
});

describe('PracticeSessionExerciseResponseSchema', () => {
  it('accepts the retained exercise_id in meta', () => {
    expect(
      Value.Check(
        PracticeSessionExerciseResponseSchema,
        practiceData('123e4567-e89b-52d3-a456-426614174000'),
      ),
    ).toBe(true);
  });

  it('still accepts a completed replay recorded before exercise_id existed', () => {
    expect(
      Value.Check(PracticeSessionExerciseResponseSchema, practiceData()),
    ).toBe(true);
  });

  it('accepts a standalone micro response only on its dedicated envelope', () => {
    const response = fixtureRecord('micro-gap_filling.response.json');
    const data = response['data'] as Record<string, unknown>;
    const meta = data['meta'] as Record<string, unknown>;
    const retained = {
      ...data,
      meta: { ...meta, exercise_id: '123e4567-e89b-52d3-a456-426614174000' },
    };
    const envelope = {
      data: retained,
      meta: { request_id: 'request-1' },
    };
    expect(Value.Check(MicroExerciseResponseSchema, data)).toBe(true);
    expect(
      Value.Check(CreateRetainedStandaloneMicroExerciseResponseSchema, data),
    ).toBe(false);
    expect(
      Value.Check(
        CreateRetainedStandaloneMicroExerciseResponseSchema,
        retained,
      ),
    ).toBe(true);
    expect(
      Value.Check(RetainedStandaloneMicroExerciseResponseSchema, retained),
    ).toBe(true);
    expect(
      Value.Check(StandaloneMicroExerciseResponseEnvelopeSchema, envelope),
    ).toBe(true);
    expect(Value.Check(RetainedWritingExerciseResponseSchema, retained)).toBe(
      false,
    );
  });
});

describe('WritingPracticeExercisePathSchema', () => {
  it.each([
    '123e4567-e89b-52d3-a456-426614174000',
    '123E4567-E89B-52D3-A456-426614174000',
  ])('accepts exercise_id %s', (exerciseId) => {
    expect(
      Value.Check(WritingPracticeExercisePathSchema, {
        exercise_id: exerciseId,
      }),
    ).toBe(true);
  });

  it.each(['not-a-uuid', '', 'provider-1'])('rejects %j', (exerciseId) => {
    expect(
      Value.Check(WritingPracticeExercisePathSchema, {
        exercise_id: exerciseId,
      }),
    ).toBe(false);
  });
});

describe('SubmitPracticeAttemptRequestSchema', () => {
  const valid = {
    answers: { '1': 'increases' },
    reported_score: { correct_count: 1, total: 4 },
    duration_ms: 42_000,
    completed_at: '2026-12-15T06:00:00.000Z',
  };

  it('accepts a full submission', () => {
    expect(Value.Check(SubmitPracticeAttemptRequestSchema, valid)).toBe(true);
  });

  it('accepts a minimal submission', () => {
    expect(
      Value.Check(SubmitPracticeAttemptRequestSchema, { answers: {} }),
    ).toBe(true);
  });

  it.each([
    [
      'array answers',
      { ...valid, answers: [{ question_no: 1, answer: 'increases' }] },
    ],
    ['wrong answer type', { ...valid, answers: { '1': 42 } }],
    ['null answer', { ...valid, answers: { '1': null } }],
    ['non-canonical question key', { ...valid, answers: { '01': 'A' } }],
    [
      'span with an unknown field',
      { ...valid, answers: { '1': [{ start: 0, end: 4, text: 'Sales' }] } },
    ],
    [
      'span with a negative offset',
      { ...valid, answers: { '1': [{ start: -1, end: 4 }] } },
    ],
    [
      'span with a fractional offset',
      { ...valid, answers: { '1': [{ start: 0.5, end: 4 }] } },
    ],
    ['negative duration', { ...valid, duration_ms: -1 }],
    [
      'negative reported count',
      { ...valid, reported_score: { correct_count: -1, total: 4 } },
    ],
    ['extra field', { ...valid, guessed_score: 10 }],
  ] as const)('rejects %s', (_label, body) => {
    expect(Value.Check(SubmitPracticeAttemptRequestSchema, body)).toBe(false);
  });

  it.each([
    ['single choice', { '1': 'A' }],
    ['multiple choice', { '1': ['B', 'D'] }],
    ['reorder', { '1': ['B', 'A', 'D', 'C'] }],
    [
      'annotation',
      {
        '1': [
          { start: 9, end: 19 },
          { start: 32, end: 42 },
        ],
      },
    ],
  ])('accepts %s answers', (_label, answers) => {
    expect(Value.Check(SubmitPracticeAttemptRequestSchema, { answers })).toBe(
      true,
    );
  });

  it.each([
    [
      '200 keys',
      Object.fromEntries(
        Array.from({ length: 200 }, (_, index) => [String(index + 1), 'x']),
      ),
      true,
    ],
    [
      '201 keys',
      Object.fromEntries(
        Array.from({ length: 201 }, (_, index) => [String(index + 1), 'x']),
      ),
      false,
    ],
    ['200 items', { '1': Array.from({ length: 200 }, () => 'A') }, true],
    ['201 items', { '1': Array.from({ length: 201 }, () => 'A') }, false],
    ['4000 characters', { '1': 'x'.repeat(4_000) }, true],
    ['4001 characters', { '1': 'x'.repeat(4_001) }, false],
  ])('%s at the schema boundary', (_label, answers, accepted) => {
    expect(Value.Check(SubmitPracticeAttemptRequestSchema, { answers })).toBe(
      accepted,
    );
  });
});

describe('PracticeAttemptResponseEnvelopeSchema', () => {
  it.each([6.5, 7.7, 1, 10])('accepts the aggregate %d', (aggregate) => {
    expect(
      Value.Check(PracticeAttemptResponseEnvelopeSchema, {
        data: {
          attempt_id: '123e4567-e89b-52d3-a456-426614174001',
          exercise_id: '123e4567-e89b-52d3-a456-426614174000',
          answers: { '1': 'increases' },
          reported_score: null,
          verified_score: { aggregate },
          aggregate_tenths: Math.round(aggregate * 10),
          grade_verification: { selected_grade_ids: {}, reasons: {} },
          duration_ms: null,
          completed_at: null,
          server_receipt_time: '2026-12-15T06:00:01.000Z',
          status: 'verified',
        },
        meta: { request_id: 'req_1' },
      }),
    ).toBe(true);
  });

  it('accepts an unverified attempt with no verified score', () => {
    expect(
      Value.Check(PracticeAttemptResponseEnvelopeSchema, {
        data: {
          attempt_id: '123e4567-e89b-52d3-a456-426614174001',
          exercise_id: '123e4567-e89b-52d3-a456-426614174000',
          answers: { '1': 'increases' },
          reported_score: null,
          verified_score: null,
          aggregate_tenths: null,
          grade_verification: {
            selected_grade_ids: {},
            reasons: { '1': 'missing_grade' },
          },
          duration_ms: null,
          completed_at: null,
          server_receipt_time: '2026-12-15T06:00:01.000Z',
          status: 'unverified',
        },
        meta: { request_id: 'req_1' },
      }),
    ).toBe(true);
  });

  it('accepts the stored attempt response', () => {
    expect(
      Value.Check(PracticeAttemptResponseEnvelopeSchema, {
        data: {
          attempt_id: '123e4567-e89b-52d3-a456-426614174001',
          exercise_id: '123e4567-e89b-52d3-a456-426614174000',
          answers: { '1': 'increases' },
          reported_score: { correct_count: 3, total: 4 },
          verified_score: { correct_count: 4, total: 4 },
          aggregate_tenths: null,
          grade_verification: null,
          duration_ms: 42_000,
          completed_at: '2026-12-15T06:00:00.000Z',
          server_receipt_time: '2026-12-15T06:00:01.000Z',
          status: 'verified',
        },
        meta: { request_id: 'req_1' },
      }),
    ).toBe(true);
  });
});
