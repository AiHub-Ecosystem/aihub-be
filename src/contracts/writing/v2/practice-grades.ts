import { type Static, Type } from '@sinclair/typebox';

import { SHORT_WRITING_ANSWER_MAX_LENGTH } from '@/modules/writing/grading/domain/writing-practice-attempt';
import type { GradeMicroExerciseRequest } from './exercises';

export const StoredExerciseGradeRequestSchema = Type.Object(
  {
    question_no: Type.Integer({ minimum: 1 }),
    user_answer: Type.String({
      minLength: 1,
      maxLength: SHORT_WRITING_ANSWER_MAX_LENGTH,
    }),
  },
  { additionalProperties: false },
);

export const StoredExerciseGradePathSchema = Type.Object(
  {
    exercise_id: Type.String({
      pattern:
        '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$',
    }),
  },
  { additionalProperties: false },
);

/** The provider request plus the stored-exercise identity it was read from. */
export interface StoredExerciseGradeDispatchInput {
  readonly exercise_id: string;
  readonly question_no: number;
  readonly user_answer: string;
  readonly grade_request: GradeMicroExerciseRequest;
  readonly grade_id: string;
  readonly answer_sha256: string;
}

export const StoredPracticeGradeResponseSchema = Type.Object(
  {
    grade_id: Type.String({ minLength: 1 }),
    exercise_id: Type.String({ minLength: 1 }),
    question_no: Type.Integer({ minimum: 1 }),
    score: Type.Integer({ minimum: 1, maximum: 10 }),
    feedback: Type.String({ minLength: 1 }),
    created_at: Type.String({ minLength: 1 }),
    answer_sha256: Type.String({ pattern: '^[0-9a-f]{64}$' }),
    outcome: Type.Literal('succeeded'),
  },
  { additionalProperties: false },
);

export type StoredPracticeGradeResponse = Static<
  typeof StoredPracticeGradeResponseSchema
>;

export const StoredPracticeGradeProviderResultSchema = Type.Object(
  {
    score: Type.Integer({ minimum: 1, maximum: 10 }),
    feedback: Type.String({ minLength: 1 }),
  },
  { additionalProperties: false },
);

export type StoredPracticeGradeProviderResult = Static<
  typeof StoredPracticeGradeProviderResultSchema
>;
