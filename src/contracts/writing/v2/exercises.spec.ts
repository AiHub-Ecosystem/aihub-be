import { Value } from '@sinclair/typebox/value';

import { fixtureRecord } from '../../../../test/support/writing/writing-micro-exercises.adapters.spec-support';
import {
  MicroExerciseResponseSchema,
  PracticeAttemptResponseEnvelopeSchema,
  PracticeSessionExerciseResponseSchema,
  SubmitPracticeAttemptRequestSchema,
  WritingPracticeExercisePathSchema,
} from './exercises';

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

  it('keeps exercise_id out of the standalone micro-exercise contract', () => {
    const response = fixtureRecord('micro-gap_filling.response.json');
    const data = response['data'] as Record<string, unknown>;
    const meta = data['meta'] as Record<string, unknown>;
    expect(
      Value.Check(MicroExerciseResponseSchema, {
        ...data,
        meta: { ...meta, exercise_id: '123e4567-e89b-52d3-a456-426614174000' },
      }),
    ).toBe(false);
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
    answers_format: 'by-question-number',
    answers: [{ question_no: 1, answer: 'increases' }],
    reported_score: { correct_count: 1, total: 4 },
    duration_ms: 42_000,
    completed_at: '2026-12-15T06:00:00.000Z',
  };

  it('accepts a full submission', () => {
    expect(Value.Check(SubmitPracticeAttemptRequestSchema, valid)).toBe(true);
  });

  it('accepts a minimal submission', () => {
    expect(
      Value.Check(SubmitPracticeAttemptRequestSchema, {
        answers_format: 'by-question-number',
        answers: [],
      }),
    ).toBe(true);
  });

  it.each([
    ['unknown answers_format', { ...valid, answers_format: 'v9' }],
    [
      'wrong answer type',
      { ...valid, answers: [{ question_no: 1, answer: 42 }] },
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
});

describe('PracticeAttemptResponseEnvelopeSchema', () => {
  it('accepts the stored attempt response', () => {
    expect(
      Value.Check(PracticeAttemptResponseEnvelopeSchema, {
        data: {
          attempt_id: '123e4567-e89b-52d3-a456-426614174001',
          exercise_id: '123e4567-e89b-52d3-a456-426614174000',
          answers_format: 'by-question-number',
          answers: [{ question_no: 1, answer: 'increases' }],
          reported_score: { correct_count: 3, total: 4 },
          verified_score: { correct_count: 4, total: 4 },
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
