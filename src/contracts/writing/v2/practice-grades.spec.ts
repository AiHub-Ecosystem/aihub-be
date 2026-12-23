import { Value } from '@sinclair/typebox/value';

import {
  StoredExerciseGradeRequestSchema,
  StoredPracticeGradeResponseSchema,
} from './practice-grades';

describe('StoredExerciseGradeRequestSchema', () => {
  it('accepts only the stored question number and exact answer', () => {
    expect(
      Value.Check(StoredExerciseGradeRequestSchema, {
        question_no: 1,
        user_answer: ' Forests play a vital role. ',
      }),
    ).toBe(true);
  });

  it.each([
    [
      'client instruction',
      { question_no: 1, user_answer: 'x', instruction: 'override' },
    ],
    [
      'client rubric',
      { question_no: 1, user_answer: 'x', ai_grading_rubric: 'override' },
    ],
    ['missing answer', { question_no: 1 }],
    ['empty answer', { question_no: 1, user_answer: '' }],
    [
      'answer over the limit',
      { question_no: 1, user_answer: 'x'.repeat(4_001) },
    ],
    ['zero question', { question_no: 0, user_answer: 'x' }],
  ] as const)('rejects %s', (_name, body) => {
    expect(Value.Check(StoredExerciseGradeRequestSchema, body)).toBe(false);
  });

  it('accepts a long-writing answer at the 4,000-character limit', () => {
    expect(
      Value.Check(StoredExerciseGradeRequestSchema, {
        question_no: 1,
        user_answer: 'x'.repeat(4_000),
      }),
    ).toBe(true);
  });
});

describe('StoredPracticeGradeResponseSchema', () => {
  const grade = {
    grade_id: 'grade_1',
    exercise_id: '123e4567-e89b-52d3-a456-426614174000',
    question_no: 1,
    score: 8,
    feedback: 'Clear answer.',
    created_at: '2026-12-16T00:00:00.000Z',
    answer_sha256: 'ab'.repeat(32),
    outcome: 'succeeded',
  };

  it('accepts the immutable successful grade record', () => {
    expect(Value.Check(StoredPracticeGradeResponseSchema, grade)).toBe(true);
  });

  it.each([
    ['zero score', { ...grade, score: 0 }],
    ['non-integer score', { ...grade, score: 7.5 }],
    ['empty feedback', { ...grade, feedback: '' }],
    ['bad answer hash', { ...grade, answer_sha256: 'not-a-digest' }],
    [
      'failed outcome on the public success record',
      { ...grade, outcome: 'failed' },
    ],
  ] as const)('rejects %s', (_name, body) => {
    expect(Value.Check(StoredPracticeGradeResponseSchema, body)).toBe(false);
  });
});
