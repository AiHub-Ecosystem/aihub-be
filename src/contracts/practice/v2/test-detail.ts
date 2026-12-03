import { type Static, Type } from '@sinclair/typebox';

import { ResponseMetaSchema } from '@/contracts/response-meta';

export const PracticeTestPathSchema = Type.Object(
  { id: Type.String({ pattern: '^[1-9][0-9]{0,9}$' }) },
  { additionalProperties: false },
);

const ContentIdSchema = Type.Union([Type.String(), Type.Integer()]);
const HtmlSchema = Type.String({
  description: 'Unsanitized HTML. The consumer must sanitize before rendering.',
});
const OptionSchema = Type.Object(
  { key: Type.String(), text: Type.String() },
  { additionalProperties: false },
);
const QuestionGroupSchema = Type.Object(
  {
    id: ContentIdSchema,
    range: Type.Array(Type.Integer()),
    type: Type.String(),
    widget: Type.String(),
    instruction: HtmlSchema,
    content: Type.Optional(
      Type.String({
        description:
          'Unsanitized HTML with {{q_N}} gap placeholders. The consumer must sanitize before rendering.',
      }),
    ),
    constraint: Type.Optional(
      Type.Object(
        {
          rule: Type.String(),
          max_words: Type.Integer(),
          allow_numbers: Type.Boolean(),
          display_text: Type.String(),
        },
        { additionalProperties: false },
      ),
    ),
    options: Type.Optional(Type.Array(OptionSchema)),
    allow_reuse: Type.Optional(Type.Boolean()),
    image: Type.Optional(
      Type.Object(
        {
          url: Type.String(),
          alt: Type.String(),
          width: Type.Integer(),
          height: Type.Integer(),
        },
        { additionalProperties: false },
      ),
    ),
    max_selections: Type.Integer(),
    questions: Type.Array(
      Type.Object(
        {
          id: ContentIdSchema,
          numbers: Type.Array(Type.Integer()),
          points_possible: Type.Integer(),
          text: Type.String(),
          options: Type.Optional(Type.Array(OptionSchema)),
        },
        { additionalProperties: false },
      ),
    ),
  },
  { additionalProperties: false },
);

const PassageSchema = Type.Object(
  {
    id: Type.Integer(),
    title: Type.String(),
    subtitle: Type.Optional(Type.String()),
    source: Type.String(),
    question_range: Type.Array(Type.Integer()),
    paragraphs: Type.Array(
      Type.Object(
        {
          id: Type.String(),
          kind: Type.String(),
          label: Type.Optional(Type.String()),
          html: HtmlSchema,
          sentences: Type.Array(
            Type.Object(
              { index: Type.Integer(), text: Type.String() },
              { additionalProperties: false },
            ),
          ),
        },
        { additionalProperties: false },
      ),
    ),
    footnotes: Type.Array(Type.String()),
  },
  { additionalProperties: false },
);

const BaseTestProperties = {
  id: Type.Integer(),
  title: Type.String(),
  source: Type.String(),
  time: Type.Integer(),
  total_questions: Type.Integer(),
  difficulty: Type.String(),
  estimated_minutes: Type.Integer(),
};

export const ListeningTestSchema = Type.Object(
  {
    ...BaseTestProperties,
    test_type: Type.Literal('full'),
    topic: Type.String(),
    thumbnail_url: Type.String(),
    audios: Type.Array(
      Type.Object(
        {
          id: Type.String(),
          url: Type.String(),
          duration_ms: Type.Integer(),
          intro_end_ms: Type.Integer(),
          mime_type: Type.String(),
        },
        { additionalProperties: false },
      ),
    ),
    parts: Type.Array(
      Type.Object(
        {
          id: Type.String(),
          part_number: Type.Integer(),
          title: Type.String(),
          audio_id: Type.String(),
          question_groups: Type.Array(QuestionGroupSchema),
        },
        { additionalProperties: false },
      ),
    ),
  },
  { additionalProperties: false },
);

export const ReadingTestSchema = Type.Object(
  {
    ...BaseTestProperties,
    test_type: Type.Literal('reading'),
    topic: Type.Optional(Type.String()),
    thumbnail_url: Type.Optional(Type.String()),
    parts: Type.Array(
      Type.Object(
        {
          id: Type.Integer(),
          part_number: Type.Integer(),
          question_groups: Type.Array(QuestionGroupSchema),
          passage: Type.Optional(PassageSchema),
        },
        { additionalProperties: false },
      ),
    ),
  },
  { additionalProperties: false },
);

export const ListeningTestResponseSchema = Type.Object(
  {
    data: Type.Object(
      { test: ListeningTestSchema },
      { additionalProperties: false },
    ),
    meta: ResponseMetaSchema,
  },
  { additionalProperties: false },
);
export const ReadingTestResponseSchema = Type.Object(
  {
    data: Type.Object(
      { test: ReadingTestSchema },
      { additionalProperties: false },
    ),
    meta: ResponseMetaSchema,
  },
  { additionalProperties: false },
);

export type ListeningTestResponse = Static<typeof ListeningTestResponseSchema>;
export type ReadingTestResponse = Static<typeof ReadingTestResponseSchema>;
