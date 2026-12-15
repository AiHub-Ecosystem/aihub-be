import { Value } from '@sinclair/typebox/value';

import { fixtureRecord } from '../../../../test/support/writing/writing-micro-exercises.adapters.spec-support';
import {
  MicroExerciseResponseSchema,
  PracticeSessionExerciseResponseSchema,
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
