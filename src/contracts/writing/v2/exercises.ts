import { type Static, Type } from '@sinclair/typebox';

import { CriterionIdSchema } from '@/contracts/writing/grading';
import {
  OBJECTIVE_EXERCISE_TYPES,
  WRITING_EXERCISE_IMAGE_URL_MAX_LENGTH,
} from '@/modules/writing/public/grading-policy';

export const MICRO_EXERCISE_TYPES = [
  ...OBJECTIVE_EXERCISE_TYPES,
  'short_writing',
] as const;

export type MicroExerciseType = (typeof MICRO_EXERCISE_TYPES)[number];

const MicroExerciseTypeSchema = Type.Union(
  MICRO_EXERCISE_TYPES.map((type) => Type.Literal(type)),
);

const ErrorCodeSchema = Type.String({
  minLength: 1,
  description:
    'Provider-owned informational code; clients must tolerate new or renamed values.',
});

const CommentSchema = Type.Object(
  {
    quote: Type.String({ minLength: 1, maxLength: 1_000 }),
    explanation: Type.String({ minLength: 1, maxLength: 1_000 }),
  },
  { additionalProperties: false },
);

const ExerciseReferenceFields = {
  prompt: Type.String({ minLength: 1, maxLength: 2_000 }),
  question_type: Type.String({ minLength: 1 }),
  image_url: Type.Optional(
    Type.Union([
      Type.String({
        minLength: 1,
        maxLength: WRITING_EXERCISE_IMAGE_URL_MAX_LENGTH,
      }),
      Type.Null(),
    ]),
  ),
  comments: Type.Array(CommentSchema, { minItems: 1 }),
};

export const WritingExerciseErrorSchema = Type.Object(
  {
    criterion: CriterionIdSchema,
    error_code: ErrorCodeSchema,
    ...ExerciseReferenceFields,
  },
  { additionalProperties: false },
);

const ExerciseSelection = {
  topic: Type.String({ minLength: 1, maxLength: 200 }),
  writing_task: Type.Union([Type.Literal(1), Type.Literal(2)]),
};

export const CreateMicroExerciseRequestSchema = Type.Object(
  {
    ...ExerciseSelection,
    ...WritingExerciseErrorSchema.properties,
    exercise_index: Type.Optional(
      Type.Unknown({ description: 'Ignored for v3 request compatibility.' }),
    ),
    reference: Type.Optional(
      Type.Unknown({ description: 'Ignored for v3 request compatibility.' }),
    ),
    exercise_type: Type.Optional(
      Type.Union([MicroExerciseTypeSchema, Type.Null()]),
    ),
  },
  { additionalProperties: false },
);

export type CreateMicroExerciseRequest = Static<
  typeof CreateMicroExerciseRequestSchema
>;

export const WritingPracticeSessionPathSchema = Type.Object(
  {
    session_id: Type.String({
      pattern:
        '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$',
    }),
  },
  { additionalProperties: false },
);

export const CreatePracticeSessionExerciseRequestSchema = Type.Object(
  {
    ...ExerciseSelection,
    criterion: CriterionIdSchema,
    error_code: ErrorCodeSchema,
    exercise_index: Type.Integer({
      minimum: 1,
      maximum: Number.MAX_SAFE_INTEGER,
    }),
    reference: Type.Optional(
      Type.Object(ExerciseReferenceFields, { additionalProperties: false }),
    ),
  },
  { additionalProperties: false },
);

export type CreatePracticeSessionExerciseInput = Static<
  typeof CreatePracticeSessionExerciseRequestSchema
> &
  Static<typeof WritingPracticeSessionPathSchema>;

export const CreateLongWritingExerciseRequestSchema = Type.Object(
  {
    ...ExerciseSelection,
    errors: Type.Array(WritingExerciseErrorSchema, {
      minItems: 2,
      maxItems: 4,
    }),
  },
  { additionalProperties: false },
);

export type CreateLongWritingExerciseRequest = Static<
  typeof CreateLongWritingExerciseRequestSchema
>;

const GradeFields = {
  instruction: Type.String({ minLength: 1 }),
  question_no: Type.Integer({ minimum: 1 }),
  question_text: Type.String({ minLength: 1 }),
  question_image: Type.Union([
    Type.String({
      minLength: 1,
      maxLength: WRITING_EXERCISE_IMAGE_URL_MAX_LENGTH,
    }),
    Type.Null(),
  ]),
  hint: Type.Array(Type.String()),
  sample_answer: Type.String({ minLength: 1 }),
  ai_grading_rubric: Type.String({ minLength: 1 }),
  note: Type.Optional(Type.Union([Type.String(), Type.Null()])),
};

export const GradeMicroExerciseRequestSchema = Type.Union([
  Type.Object(
    {
      exercise_type: Type.Literal('short_writing'),
      ...GradeFields,
      user_answer: Type.String({ minLength: 1, maxLength: 1_500 }),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      exercise_type: Type.Literal('long_writing'),
      ...GradeFields,
      user_answer: Type.String({ minLength: 1, maxLength: 4_000 }),
    },
    { additionalProperties: false },
  ),
]);

export type GradeMicroExerciseRequest = Static<
  typeof GradeMicroExerciseRequestSchema
>;

const StringList = Type.Array(Type.String());

const ExerciseItemFields = {
  questions_no: Type.Integer({ minimum: 1 }),
  question_text: Type.String(),
  question_image: Type.Union([
    Type.String({ maxLength: WRITING_EXERCISE_IMAGE_URL_MAX_LENGTH }),
    Type.Null(),
  ]),
  explanation: Type.String(),
};

const MicroMetaFields = {
  id: Type.String({ minLength: 1 }),
  ai_grading: Type.String(),
  difficulty: Type.String(),
  topic: Type.String(),
  instruction: Type.String(),
  number_of_questions: Type.Integer({ minimum: 1 }),
  rationale_for_exercise: Type.Union([Type.String(), Type.Null()]),
};

const MicroResponseData = <
  TType extends MicroExerciseType,
  TItem extends ReturnType<typeof Type.Object>,
>(
  type: TType,
  item: TItem,
) =>
  Type.Object(
    {
      meta: Type.Object(
        {
          ...MicroMetaFields,
          type: Type.Literal(type),
          error_code: Type.String(),
        },
        { additionalProperties: false },
      ),
      exercise: Type.Array(item, { minItems: 1 }),
    },
    { additionalProperties: false },
  );

const MultipleChoiceOptions = Type.Object(
  {
    A: Type.String(),
    B: Type.String(),
    C: Type.String(),
    D: Type.String(),
  },
  { additionalProperties: false },
);

const MultipleChoiceSingle = MicroResponseData(
  'multiple_choice_single',
  Type.Object(
    {
      ...ExerciseItemFields,
      options: MultipleChoiceOptions,
      correct: Type.String(),
    },
    { additionalProperties: false },
  ),
);

const MultipleChoiceMultiple = MicroResponseData(
  'multiple_choice_multiple',
  Type.Object(
    {
      ...ExerciseItemFields,
      options: MultipleChoiceOptions,
      correct: Type.Array(Type.String(), { minItems: 1, maxItems: 4 }),
    },
    { additionalProperties: false },
  ),
);

const ChooseFromList = MicroResponseData(
  'choose_from_list',
  Type.Object(
    {
      ...ExerciseItemFields,
      options: Type.Array(Type.String(), { minItems: 2 }),
      correct: Type.String(),
    },
    { additionalProperties: false },
  ),
);

const GapFilling = MicroResponseData(
  'gap_filling',
  Type.Object(
    {
      ...ExerciseItemFields,
      correct: StringList,
    },
    { additionalProperties: false },
  ),
);

const Annotation = MicroResponseData(
  'annotation',
  Type.Object(
    {
      ...ExerciseItemFields,
      text_for_annotation: Type.String(),
      correct: StringList,
    },
    { additionalProperties: false },
  ),
);

const Reorder = MicroResponseData(
  'reorder',
  Type.Object(
    {
      ...ExerciseItemFields,
      options: Type.Array(Type.String(), { minItems: 2 }),
      correct: Type.String(),
    },
    { additionalProperties: false },
  ),
);

const OpenWritingAnswer = Type.Object(
  {
    sample_answer: Type.String(),
    ai_grading_rubric: Type.String(),
    note: Type.Union([Type.String(), Type.Null()]),
  },
  { additionalProperties: false },
);

const ShortWriting = MicroResponseData(
  'short_writing',
  Type.Object(
    {
      ...ExerciseItemFields,
      hint: StringList,
      correct: OpenWritingAnswer,
    },
    { additionalProperties: false },
  ),
);

export const MICRO_EXERCISE_RESPONSE_SCHEMAS = {
  multiple_choice_single: MultipleChoiceSingle,
  multiple_choice_multiple: MultipleChoiceMultiple,
  choose_from_list: ChooseFromList,
  gap_filling: GapFilling,
  annotation: Annotation,
  reorder: Reorder,
  short_writing: ShortWriting,
} as const;

export const MicroExerciseResponseSchema = Type.Union([
  MICRO_EXERCISE_RESPONSE_SCHEMAS.multiple_choice_single,
  MICRO_EXERCISE_RESPONSE_SCHEMAS.multiple_choice_multiple,
  MICRO_EXERCISE_RESPONSE_SCHEMAS.choose_from_list,
  MICRO_EXERCISE_RESPONSE_SCHEMAS.gap_filling,
  MICRO_EXERCISE_RESPONSE_SCHEMAS.annotation,
  MICRO_EXERCISE_RESPONSE_SCHEMAS.reorder,
  MICRO_EXERCISE_RESPONSE_SCHEMAS.short_writing,
]);

export type MicroExerciseResponse = Static<typeof MicroExerciseResponseSchema>;

export const PlannedMicroExerciseTypesSchema = Type.Array(
  MicroExerciseTypeSchema,
  { minItems: 3 },
);

export const WritingPracticeExercisePathSchema = Type.Object(
  {
    exercise_id: Type.String({
      pattern:
        '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$',
    }),
  },
  { additionalProperties: false },
);

// `exercise_id` is optional here only so a completed replay recorded before
// this release — which carries none — still validates for the rest of its
// window (ADR-0254 decision 9). New practice responses always carry it.
export const PracticeSessionExerciseResponseSchema = Type.Union(
  MicroExerciseResponseSchema.anyOf.map((variant) =>
    Type.Object(
      {
        ...variant.properties,
        meta: Type.Object(
          {
            ...variant.properties.meta.properties,
            exercise_id: Type.Optional(Type.String({ minLength: 1 })),
          },
          { additionalProperties: false },
        ),
        planned_types: PlannedMicroExerciseTypesSchema,
      },
      { additionalProperties: false },
    ),
  ),
);

export type PracticeSessionExerciseResponse = Static<
  typeof PracticeSessionExerciseResponseSchema
>;

/** The retained-snapshot read (#2411) in the standard success envelope. */
export const PracticeExerciseResponseEnvelopeSchema = Type.Object(
  {
    data: PracticeSessionExerciseResponseSchema,
    meta: Type.Object(
      { request_id: Type.String({ minLength: 1 }) },
      { additionalProperties: false },
    ),
  },
  { additionalProperties: false },
);

export type PracticeExerciseResponseEnvelope = Static<
  typeof PracticeExerciseResponseEnvelopeSchema
>;

const PracticeAttemptScoreSchema = Type.Object(
  {
    correct_count: Type.Integer({ minimum: 0 }),
    total: Type.Integer({ minimum: 0 }),
  },
  { additionalProperties: false },
);

/** One annotation highlight: UTF-16 offsets into `text_for_annotation`. */
export const PracticeAnnotationSpanSchema = Type.Object(
  {
    start: Type.Integer({ minimum: 0 }),
    end: Type.Integer({ minimum: 0 }),
  },
  { additionalProperties: false },
);

/**
 * Submitted answers keyed by `questions_no` as a decimal string (ADR-0254
 * decision 11 and the practice grading vectors): a string for gap filling,
 * choose-from-list and single choice, an array of letters for multiple
 * choice and reorder, and an array of spans for annotation. The retained
 * exercise decides which shape a question accepts; the server rejects any
 * other with `400 INVALID_REQUEST` and a field path.
 */
const PracticeAttemptAnswersSchema = Type.Record(
  Type.String({ pattern: '^[1-9][0-9]*$' }),
  Type.Union([
    Type.String({ maxLength: 2_000 }),
    Type.Array(Type.String({ minLength: 1, maxLength: 2 }), {
      maxItems: 200,
    }),
    Type.Array(PracticeAnnotationSpanSchema, { maxItems: 200 }),
  ]),
  // Closed so a non-canonical key such as "01" is rejected with a field path
  // instead of being silently dropped by parsing.
  { additionalProperties: false, maxProperties: 200 },
);

/**
 * One immutable attempt submission (#2412). The bundle and direct API
 * clients both send `answers` in this keyed form; the earlier array form
 * shipped in 2.23.0 was replaced before any client integrated (#2412
 * alignment, accepted under ADR-0254 decision 11).
 */
export const SubmitPracticeAttemptRequestSchema = Type.Object(
  {
    answers: PracticeAttemptAnswersSchema,
    reported_score: Type.Optional(PracticeAttemptScoreSchema),
    duration_ms: Type.Optional(Type.Integer({ minimum: 0 })),
    completed_at: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
  },
  { additionalProperties: false },
);

export type SubmitPracticeAttemptRequest = Static<
  typeof SubmitPracticeAttemptRequestSchema
>;

const GradeVerificationReasons = Type.Record(
  Type.String(),
  Type.Union([Type.Literal('missing_grade'), Type.Literal('grade_failed')]),
);

// No multipleOf: TypeBox and Ajv reject exact tenths like 6.5 on float
// precision, and aggregate_tenths already carries the exact integer value.
const AggregateScore = Type.Object(
  { aggregate: Type.Number({ minimum: 1, maximum: 10 }) },
  { additionalProperties: false },
);

const GradeVerification = Type.Object(
  {
    selected_grade_ids: Type.Record(Type.String(), Type.String()),
    reasons: GradeVerificationReasons,
  },
  { additionalProperties: false },
);

/**
 * The 2.26.0 shape plus #2414's verification additions (ADR-0254 decision
 * 17). Only a short_writing attempt can be `unverified`; before 2.27.0 the
 * attempt route accepted only gap_filling, so no client received one.
 */
export const PracticeAttemptResponseDataSchema = Type.Object(
  {
    attempt_id: Type.String({ minLength: 1 }),
    exercise_id: Type.String({ minLength: 1 }),
    answers: PracticeAttemptAnswersSchema,
    reported_score: Type.Union([PracticeAttemptScoreSchema, Type.Null()]),
    verified_score: Type.Union([
      PracticeAttemptScoreSchema,
      AggregateScore,
      Type.Null(),
    ]),
    duration_ms: Type.Union([Type.Integer({ minimum: 0 }), Type.Null()]),
    completed_at: Type.Union([
      Type.String({ minLength: 1, maxLength: 64 }),
      Type.Null(),
    ]),
    server_receipt_time: Type.String({ minLength: 1 }),
    status: Type.Union([Type.Literal('verified'), Type.Literal('unverified')]),
    /** Additions (#2414): absent on attempts recorded before 2.27.0. */
    aggregate_tenths: Type.Optional(
      Type.Union([Type.Integer({ minimum: 10, maximum: 100 }), Type.Null()]),
    ),
    grade_verification: Type.Optional(
      Type.Union([GradeVerification, Type.Null()]),
    ),
  },
  { additionalProperties: false },
);

export type PracticeAttemptResponseData = Static<
  typeof PracticeAttemptResponseDataSchema
>;

export type PracticeAttemptResponseEnvelope = Static<
  typeof PracticeAttemptResponseEnvelopeSchema
>;

/** The submitted-attempt response in the standard success envelope. */
export const PracticeAttemptResponseEnvelopeSchema = Type.Object(
  {
    data: PracticeAttemptResponseDataSchema,
    meta: Type.Object(
      { request_id: Type.String({ minLength: 1 }) },
      { additionalProperties: false },
    ),
  },
  { additionalProperties: false },
);

/** The embed entry's own query contract (#2412): both values are optional
 * at the schema level because every malformed combination is the same 404. */
export const WritingEmbedEntryQuerySchema = Type.Object(
  {
    e: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
    parent: Type.Optional(Type.String({ minLength: 1, maxLength: 512 })),
  },
  { additionalProperties: true },
);

const LongWritingExerciseResponse = Type.Object(
  {
    meta: Type.Object(
      {
        id: Type.String({ minLength: 1 }),
        type: Type.Literal('long_writing'),
        ai_grading: Type.String(),
        error_code: StringList,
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
          ...ExerciseItemFields,
          hint: StringList,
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

export const MicroExerciseGradeResponseSchema = Type.Object(
  {
    score: Type.Integer({ minimum: 1, maximum: 10 }),
    comment: Type.String({ minLength: 1 }),
  },
  { additionalProperties: false },
);

export type MicroExerciseGradeResponse = Static<
  typeof MicroExerciseGradeResponseSchema
>;
