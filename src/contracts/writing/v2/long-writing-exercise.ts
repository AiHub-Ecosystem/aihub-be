import { type Static, Type } from '@sinclair/typebox';

import { WRITING_EXERCISE_IMAGE_URL_MAX_LENGTH } from '@/modules/writing/public/grading-policy';

const UUID_PATTERN =
  '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$';

const LongWritingExerciseResponse = Type.Object(
  {
    meta: Type.Object(
      {
        id: Type.String({ minLength: 1 }),
        // Optional both ways: a replay stored before retained IDs has none, and
        // one stored by the release that retains exercises must validate here.
        exercise_id: Type.Optional(Type.String({ pattern: UUID_PATTERN })),
        type: Type.Literal('long_writing'),
        ai_grading: Type.String(),
        error_code: Type.Array(Type.String()),
        difficulty: Type.String(),
        topic: Type.String(),
        instruction: Type.String(),
        number_of_questions: Type.Integer({ minimum: 1 }),
      },
      { additionalProperties: false },
    ),
    exercise: Type.Array(
      Type.Object(
        {
          questions_no: Type.Integer({ minimum: 1 }),
          question_text: Type.String(),
          question_image: Type.Union([
            Type.String({ maxLength: WRITING_EXERCISE_IMAGE_URL_MAX_LENGTH }),
            Type.Null(),
          ]),
          explanation: Type.String(),
          hint: Type.Array(Type.String()),
          correct: Type.Object(
            {
              sample_answer: Type.String(),
              ai_grading_rubric: Type.String(),
            },
            { additionalProperties: false },
          ),
        },
        { additionalProperties: false },
      ),
      { minItems: 1 },
    ),
  },
  { additionalProperties: false },
);

export const LongWritingExerciseResponseSchema = LongWritingExerciseResponse;
export type LongWritingExerciseResponse = Static<
  typeof LongWritingExerciseResponseSchema
>;
