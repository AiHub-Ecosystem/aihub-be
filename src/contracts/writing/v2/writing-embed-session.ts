import { type Static, Type } from '@sinclair/typebox';
import { CreatePracticeSessionExerciseRequestSchema } from './exercises';
import { StoredPracticeGradeResponseSchema } from './practice-grades';

const { topic, writing_task, criterion, error_code, reference } =
  CreatePracticeSessionExerciseRequestSchema.properties;

const ParentOriginSchema = Type.Optional(
  Type.String({ minLength: 1, maxLength: 512 }),
);

export const CreateWritingEmbedSessionRequestSchema = Type.Union([
  Type.Object(
    {
      exercise_id: Type.String({ minLength: 1, maxLength: 64 }),
      parent_origin: ParentOriginSchema,
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      topic,
      writing_task,
      criterion,
      error_code,
      reference,
      parent_origin: ParentOriginSchema,
    },
    { additionalProperties: false },
  ),
]);
export type CreateWritingEmbedSessionRequest = Static<
  typeof CreateWritingEmbedSessionRequestSchema
>;

export const WritingEmbedSessionResponseEnvelopeSchema = Type.Object(
  {
    data: Type.Object(
      {
        iframe_url: Type.String({ format: 'uri' }),
        exercise_id: Type.String({ minLength: 1 }),
        expires_at: Type.String({ format: 'date-time' }),
      },
      { additionalProperties: false },
    ),
    meta: Type.Object(
      { request_id: Type.String({ minLength: 1 }) },
      { additionalProperties: false },
    ),
  },
  { additionalProperties: false },
);
export type WritingEmbedSessionResponseEnvelope = Static<
  typeof WritingEmbedSessionResponseEnvelopeSchema
>;

const WritingEmbedAttemptSummaryFields = {
  attempt_id: Type.String(),
  completed_at: Type.Union([Type.String(), Type.Null()]),
  server_receipt_time: Type.String(),
  status: Type.Union([Type.Literal('verified'), Type.Literal('unverified')]),
  score: Type.Union([
    Type.Object(
      {
        correct_count: Type.Integer({ minimum: 0 }),
        total: Type.Integer({ minimum: 0 }),
      },
      { additionalProperties: false },
    ),
    Type.Object(
      {
        aggregate: Type.Number({ minimum: 1, maximum: 10 }),
      },
      { additionalProperties: false },
    ),
    Type.Null(),
  ]),
};

export const WritingEmbedAttemptSummarySchema = Type.Object(
  WritingEmbedAttemptSummaryFields,
  { additionalProperties: false },
);
export type WritingEmbedAttemptSummary = Static<
  typeof WritingEmbedAttemptSummarySchema
>;

export const WritingEmbedAttemptResponseDataSchema = Type.Object(
  {
    ...WritingEmbedAttemptSummaryFields,
    exercise_id: Type.String(),
  },
  { additionalProperties: false },
);
export type WritingEmbedAttemptResponseData = Static<
  typeof WritingEmbedAttemptResponseDataSchema
>;

export const WritingEmbedAttemptResponseEnvelopeSchema = Type.Object(
  {
    data: WritingEmbedAttemptResponseDataSchema,
    meta: Type.Object(
      { request_id: Type.String({ minLength: 1 }) },
      { additionalProperties: false },
    ),
  },
  { additionalProperties: false },
);
export type WritingEmbedAttemptResponseEnvelope = Static<
  typeof WritingEmbedAttemptResponseEnvelopeSchema
>;

export const WritingEmbedLearnerViewSchema = Type.Object(
  {
    exercise: Type.Object(
      {
        meta: Type.Object(
          {
            id: Type.Optional(Type.String()),
            type: Type.String(),
            exercise_id: Type.String(),
            topic: Type.Optional(Type.String()),
            instruction: Type.Optional(Type.String()),
            difficulty: Type.Optional(Type.String()),
            number_of_questions: Type.Optional(Type.Integer()),
          },
          { additionalProperties: false },
        ),
        exercise: Type.Array(
          Type.Object(
            {
              questions_no: Type.Integer({ minimum: 1 }),
              question_text: Type.String(),
              question_image: Type.Optional(
                Type.Union([Type.String(), Type.Null()]),
              ),
              options: Type.Optional(
                Type.Union([
                  Type.Object(
                    {
                      A: Type.String(),
                      B: Type.String(),
                      C: Type.String(),
                      D: Type.String(),
                    },
                    { additionalProperties: false },
                  ),
                  Type.Array(Type.String()),
                ]),
              ),
              text_for_annotation: Type.Optional(Type.String()),
              hint: Type.Optional(Type.Array(Type.String())),
            },
            { additionalProperties: false },
          ),
        ),
      },
      { additionalProperties: false },
    ),
    attempts: Type.Array(WritingEmbedAttemptSummarySchema, { maxItems: 20 }),
    expires_at: Type.String(),
  },
  { additionalProperties: false },
);
export const WritingEmbedLearnerViewEnvelopeSchema = Type.Object(
  {
    data: WritingEmbedLearnerViewSchema,
    meta: Type.Object(
      { request_id: Type.String({ minLength: 1 }) },
      { additionalProperties: false },
    ),
  },
  { additionalProperties: false },
);
export type WritingEmbedLearnerViewEnvelope = Static<
  typeof WritingEmbedLearnerViewEnvelopeSchema
>;

const { grade_id, exercise_id, question_no, score, feedback, created_at } =
  StoredPracticeGradeResponseSchema.properties;

export const WritingEmbedGradeResponseDataSchema = Type.Object(
  { grade_id, exercise_id, question_no, score, feedback, created_at },
  { additionalProperties: false },
);

export const WritingEmbedGradeResponseEnvelopeSchema = Type.Object(
  {
    data: WritingEmbedGradeResponseDataSchema,
    meta: Type.Object(
      { request_id: Type.String({ minLength: 1 }) },
      { additionalProperties: false },
    ),
  },
  { additionalProperties: false },
);
export type WritingEmbedGradeResponseEnvelope = Static<
  typeof WritingEmbedGradeResponseEnvelopeSchema
>;
