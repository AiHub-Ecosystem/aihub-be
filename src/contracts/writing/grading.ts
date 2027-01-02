import { type Static, type TString, Type } from '@sinclair/typebox';

import { ModelQuote, ModelText } from '@/contracts/model-text';
import {
  CRITERION_IDS,
  TASK1_IMAGE_URL_MAX_LENGTH,
  WRITING_ESSAY_MAX_LENGTH,
} from '@/modules/writing/public/grading-policy';

import { ChartTypeSchema } from './task1';

export {
  CRITERION_IDS,
  type CriterionId,
} from '@/modules/writing/public/grading-policy';

/**
 * Downstream only produces Vietnamese feedback today. Widening this later is a
 * non-breaking change; narrowing would not be, so it starts closed.
 */
const LANGUAGES = ['vi'] as const;

const LanguageSchema = Type.Union(
  LANGUAGES.map((value) => Type.Literal(value)),
);

/**
 * IELTS awards whole and half bands only. `multipleOf` accepts both the integer
 * criterion scores and the float overall band the downstream returns, so the
 * schema must not force a float type.
 */
const BandSchema = Type.Number({ minimum: 0, maximum: 9, multipleOf: 0.5 });

/**
 * TypeBox counts `maxLength` in UTF-16 code units, the unit of JavaScript's
 * `length`. JSON Schema counts code points, so the published limit says which
 * one AIHUB applies (#847). Counting units is never looser than counting code
 * points, so a text AIHUB accepts also fits a provider that counts either way.
 */
const LENGTH_UNIT_NOTE =
  'The limit counts UTF-16 code units. A character outside the Basic Multilingual Plane, such as most emoji, counts as 2.';

/**
 * The one essay field both Writing majors publish (#1980). The /v1 and /v2
 * Task 1 and Task 2 request contracts all build their `essay` from this
 * schema, so the length ceiling cannot diverge between majors. /v2 passes
 * its own description to state its additional word limit; the ceiling
 * itself never varies.
 */
export function EssaySchema(description: string = LENGTH_UNIT_NOTE): TString {
  return Type.String({
    minLength: 1,
    maxLength: WRITING_ESSAY_MAX_LENGTH,
    description,
  });
}

export const CriterionIdSchema = Type.Union(
  CRITERION_IDS.map((value) => Type.Literal(value)),
);

export const GradeTask1RequestSchema = Type.Object(
  {
    question: Type.String({
      minLength: 1,
      maxLength: 2_000,
      description: LENGTH_UNIT_NOTE,
    }),
    chart_type: ChartTypeSchema,
    essay: EssaySchema(),
    image_url: Type.String({
      format: 'uri',
      pattern: '^[hH][tT][tT][pP][sS]://',
      maxLength: TASK1_IMAGE_URL_MAX_LENGTH,
      description:
        'HTTPS URL without userinfo or a non-443 port. The host must be a name, not an IP address, and must be able to be public (no single-label, localhost, .local, .home.arpa, or .internal names); resolved addresses are checked by AI Writing.',
    }),
    language: Type.Optional(LanguageSchema),
  },
  { additionalProperties: false },
);

export type GradeTask1Request = Static<typeof GradeTask1RequestSchema>;

export const GradeTask2RequestSchema = Type.Object(
  {
    question: Type.String({
      minLength: 1,
      maxLength: 2_000,
      description: LENGTH_UNIT_NOTE,
    }),
    // Unlike Task 1, this really is a subject such as `education`.
    topic: Type.String({
      minLength: 1,
      maxLength: 200,
      description: LENGTH_UNIT_NOTE,
    }),
    essay: EssaySchema(),
    language: Type.Optional(LanguageSchema),
  },
  { additionalProperties: false },
);

export type GradeTask2Request = Static<typeof GradeTask2RequestSchema>;

/**
 * `criteria` is an array rather than four fixed fields because Task 1 and
 * Task 2 differ in their first criterion. A stable `id` lets one client
 * component render both tasks. Order is part of the contract.
 */
export const GradeResponseSchema = Type.Object(
  {
    overall_band: BandSchema,
    language: LanguageSchema,
    criteria: Type.Array(
      Type.Object(
        {
          id: CriterionIdSchema,
          name: ModelText(),
          band: BandSchema,
          band_reason: ModelText(),
          strengths: Type.Array(ModelText()),
          improvements: Type.Array(ModelText()),
        },
        { additionalProperties: false },
      ),
      { minItems: 4, maxItems: 4 },
    ),
    summary: ModelText(),
    suggestions: Type.Array(ModelText()),
    next_steps: Type.Array(ModelText()),
    // Commentary anchored to a quote from the essay. Not a replacement
    // suggestion: downstream returns `{quote, explanation}`, never a rewrite.
    annotations: Type.Array(
      Type.Object(
        {
          criterion: CriterionIdSchema,
          issue: ModelText(),
          quote: ModelQuote(),
          explanation: ModelText(),
        },
        { additionalProperties: false },
      ),
    ),
  },
  { additionalProperties: false },
);

export type GradeResponse = Static<typeof GradeResponseSchema>;

export { BandSchema };
