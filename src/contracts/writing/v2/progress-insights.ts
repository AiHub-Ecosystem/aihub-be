import { type Static, Type } from '@sinclair/typebox';

import { ModelQuote, ModelText } from '@/contracts/model-text';

export const PROGRESS_INSIGHTS_MIN_LIMIT = 1;
export const PROGRESS_INSIGHTS_MAX_LIMIT = 50;
export const PROGRESS_INSIGHTS_DEFAULT_LIMIT = 20;

// The contract fixes only the 50-essay timeline ceiling (sections 4 and 6).
// The other array ceilings leave headroom above the captured shapes while
// keeping one untrusted provider response bounded inside the 256 KiB cap:
// - historical_comparison: 4 criteria (TR_TA, CC, LR, GRA)
// - trend_details: 4 criteria plus OVERALL
// - excluded_essay_ids / source_essay_ids / weaknesses: the 50-essay window
// - weakness evidence: 10 FREQUENCY/IMPACT items per weakness
// - insights / evidence_refs: 20 items (capture has 3 insights, <=2 refs each)
export const PROGRESS_INSIGHTS_MAX_COMPARISON_ITEMS = 4;
export const PROGRESS_INSIGHTS_MAX_TIMELINE_ITEMS = 50;
export const PROGRESS_INSIGHTS_MAX_TREND_DETAIL_ITEMS = 5;
export const PROGRESS_INSIGHTS_MAX_EXCLUDED_ESSAY_IDS = 50;
export const PROGRESS_INSIGHTS_MAX_WEAKNESSES = 50;
export const PROGRESS_INSIGHTS_MAX_WEAKNESS_EVIDENCE = 10;
export const PROGRESS_INSIGHTS_MAX_EVIDENCE_SOURCE_ESSAYS = 50;
export const PROGRESS_INSIGHTS_MAX_INSIGHTS = 20;
export const PROGRESS_INSIGHTS_MAX_EVIDENCE_REFS = 20;

const PROGRESS_INSIGHTS_LIMIT_PATTERN = '^(?:[1-9]|[1-4][0-9]|50)$';

export const ProgressTaskTypeSchema = Type.Union([
  Type.Literal('task_1'),
  Type.Literal('task_2'),
]);
export type ProgressTaskType = Static<typeof ProgressTaskTypeSchema>;

export const ProgressNoDataTaskTypeSchema = Type.Union([
  Type.Literal('task_1'),
  Type.Literal('task_2'),
  Type.Literal('all'),
]);

export const ProgressCriterionSchema = Type.Union([
  Type.Literal('TR_TA'),
  Type.Literal('CC'),
  Type.Literal('LR'),
  Type.Literal('GRA'),
]);

export const ProgressScopeCriterionSchema = Type.Union([
  Type.Literal('TR_TA'),
  Type.Literal('CC'),
  Type.Literal('LR'),
  Type.Literal('GRA'),
  Type.Literal('OVERALL'),
]);

export const ProgressChangeSchema = Type.Union([
  Type.Literal('INCREASE'),
  Type.Literal('DECREASE'),
  Type.Literal('STABLE'),
]);

export const ProgressTrendSchema = Type.Union([
  Type.Literal('IMPROVING'),
  Type.Literal('DECLINING'),
  Type.Literal('STABLE'),
  Type.Literal('INSUFFICIENT_DATA'),
]);

export const ProgressWeaknessLifecycleSchema = Type.Union([
  Type.Literal('NEW'),
  Type.Literal('RECURRING'),
  Type.Literal('IMPROVING'),
  Type.Literal('RESOLVED'),
]);

export const ProgressAcademicPrioritySchema = Type.Union([
  Type.Literal('P1'),
  Type.Literal('P2'),
  Type.Literal('P3'),
  Type.Literal('P4'),
  Type.Literal('P5'),
]);

export const ProgressWeaknessEvidenceTypeSchema = Type.Union([
  Type.Literal('FREQUENCY'),
  Type.Literal('IMPACT'),
]);

export const ProgressInsightTypeSchema = Type.Union([
  Type.Literal('HIGHLIGHT_IMPROVEMENT'),
  Type.Literal('STAGNATION_OR_DECLINE'),
  Type.Literal('TOP_WEAKNESS'),
]);

/** Published OpenAPI query contract; integers are validated from strings at ingress. */
export const WritingV2ProgressInsightsQuerySchema = Type.Object(
  {
    task_type: Type.Optional(ProgressTaskTypeSchema),
    limit: Type.Optional(
      Type.Integer({
        minimum: PROGRESS_INSIGHTS_MIN_LIMIT,
        maximum: PROGRESS_INSIGHTS_MAX_LIMIT,
        default: PROGRESS_INSIGHTS_DEFAULT_LIMIT,
        description:
          'Maximum number of graded essays included in the timeline (1 to 50).',
      }),
    ),
  },
  { additionalProperties: false },
);

/** Strict querystring schema for Fastify's raw string query parameters. */
export const WritingV2ProgressInsightsRawQuerySchema = Type.Object(
  {
    task_type: Type.Optional(ProgressTaskTypeSchema),
    limit: Type.Optional(
      Type.String({ pattern: PROGRESS_INSIGHTS_LIMIT_PATTERN }),
    ),
  },
  { additionalProperties: false },
);

export interface WritingV2ProgressInsightsInput {
  readonly task_type?: ProgressTaskType;
  readonly limit: number;
}

export const ProgressAnalysisScopeSchema = Type.Object(
  {
    total_graded_essays: Type.Integer({ minimum: 0 }),
    baseline_window: Type.Integer({ minimum: 0 }),
    baseline_sample_size: Type.Integer({ minimum: 0 }),
    trend_min_sample: Type.Integer({ minimum: 0 }),
    weakness_window: Type.Integer({ minimum: 0 }),
  },
  { additionalProperties: false },
);

export const ProgressCurrentEssaySchema = Type.Object(
  {
    essay_id: ModelText(),
    question: ModelQuote(),
    task_type: ProgressTaskTypeSchema,
    graded_at: ModelText(),
    sequence_number: Type.Integer({ minimum: 0 }),
  },
  { additionalProperties: false },
);

export const ProgressScoreSummarySchema = Type.Object(
  {
    current_overall: Type.Number(),
    baseline_overall: Type.Number(),
    delta_overall: Type.Number(),
    change: ProgressChangeSchema,
    trend: ProgressTrendSchema,
    trend_basis: ModelText(),
  },
  { additionalProperties: false },
);

export const ProgressHistoricalComparisonItemSchema = Type.Object(
  {
    criterion: ProgressCriterionSchema,
    display_name: ModelText(),
    current_score: Type.Number(),
    baseline_score: Type.Number(),
    delta: Type.Number(),
    change: ProgressChangeSchema,
    trend: ProgressTrendSchema,
  },
  { additionalProperties: false },
);

export const ProgressTimelineScoresSchema = Type.Object(
  {
    OVERALL: Type.Number(),
    TR_TA: Type.Number(),
    CC: Type.Number(),
    LR: Type.Number(),
    GRA: Type.Number(),
  },
  { additionalProperties: false },
);

export const ProgressTimelineEntrySchema = Type.Object(
  {
    essay_id: ModelText(),
    graded_at: ModelText(),
    scores: ProgressTimelineScoresSchema,
    is_current: Type.Boolean(),
    is_outlier: Type.Boolean(),
  },
  { additionalProperties: false },
);

export const ProgressTrendDetailSchema = Type.Object(
  {
    criterion: ProgressScopeCriterionSchema,
    sample_size: Type.Integer({ minimum: 0 }),
    classification: ProgressTrendSchema,
    excluded_essay_ids: Type.Array(ModelText(), {
      maxItems: PROGRESS_INSIGHTS_MAX_EXCLUDED_ESSAY_IDS,
    }),
  },
  { additionalProperties: false },
);

export const ProgressWeaknessEvidenceSchema = Type.Object(
  {
    type: ProgressWeaknessEvidenceTypeSchema,
    text: ModelText(),
    source_essay_ids: Type.Array(ModelText(), {
      maxItems: PROGRESS_INSIGHTS_MAX_EVIDENCE_SOURCE_ESSAYS,
    }),
  },
  { additionalProperties: false },
);

export const ProgressWeaknessSchema = Type.Object(
  {
    weakness_id: ModelText(),
    title: ModelText(),
    criterion: ProgressScopeCriterionSchema,
    lifecycle: ProgressWeaknessLifecycleSchema,
    academic_priority: ProgressAcademicPrioritySchema,
    rank: Type.Integer({ minimum: 0 }),
    occurrence_count: Type.Integer({ minimum: 0 }),
    window_size: Type.Integer({ minimum: 0 }),
    frequency: Type.Number({ minimum: 0 }),
    consecutive_absent_count: Type.Integer({ minimum: 0 }),
    evidence: Type.Array(ProgressWeaknessEvidenceSchema, {
      maxItems: PROGRESS_INSIGHTS_MAX_WEAKNESS_EVIDENCE,
    }),
  },
  { additionalProperties: false },
);

export const ProgressInsightItemSchema = Type.Object(
  {
    type: ProgressInsightTypeSchema,
    title: ModelText(),
    body: ModelText(),
    criterion: ProgressScopeCriterionSchema,
    evidence_refs: Type.Array(ModelText(), {
      maxItems: PROGRESS_INSIGHTS_MAX_EVIDENCE_REFS,
    }),
  },
  { additionalProperties: false },
);

export const ProgressSummarySchema = Type.Object(
  {
    headline: ModelText(),
    insights: Type.Array(ProgressInsightItemSchema, {
      maxItems: PROGRESS_INSIGHTS_MAX_INSIGHTS,
    }),
    grounding_note: ModelText(),
  },
  { additionalProperties: false },
);

export const WritingV2ProgressInsightsWithHistorySchema = Type.Object(
  {
    current_essay: ProgressCurrentEssaySchema,
    analysis_scope: ProgressAnalysisScopeSchema,
    score_summary: ProgressScoreSummarySchema,
    historical_comparison: Type.Array(ProgressHistoricalComparisonItemSchema, {
      maxItems: PROGRESS_INSIGHTS_MAX_COMPARISON_ITEMS,
    }),
    timeline: Type.Array(ProgressTimelineEntrySchema, {
      maxItems: PROGRESS_INSIGHTS_MAX_TIMELINE_ITEMS,
    }),
    trend_details: Type.Array(ProgressTrendDetailSchema, {
      maxItems: PROGRESS_INSIGHTS_MAX_TREND_DETAIL_ITEMS,
    }),
    weaknesses: Type.Array(ProgressWeaknessSchema, {
      maxItems: PROGRESS_INSIGHTS_MAX_WEAKNESSES,
    }),
    progress_summary: ProgressSummarySchema,
  },
  { additionalProperties: false },
);

export const WritingV2ProgressInsightsNoDataSchema = Type.Object(
  {
    status: Type.Literal('NO_DATA'),
    user_id: ModelText(),
    task_type: ProgressNoDataTaskTypeSchema,
    total_graded_essays: Type.Integer({ minimum: 0 }),
    current_essay: Type.Null(),
    analysis_scope: ProgressAnalysisScopeSchema,
    score_summary: Type.Null(),
    historical_comparison: Type.Array(ProgressHistoricalComparisonItemSchema, {
      maxItems: 0,
    }),
    timeline: Type.Array(ProgressTimelineEntrySchema, { maxItems: 0 }),
    trend_details: Type.Array(ProgressTrendDetailSchema, { maxItems: 0 }),
    weaknesses: Type.Array(ProgressWeaknessSchema, { maxItems: 0 }),
    progress_summary: ProgressSummarySchema,
  },
  { additionalProperties: false },
);

export const WritingV2ProgressInsightsResponseSchema = Type.Union([
  WritingV2ProgressInsightsWithHistorySchema,
  WritingV2ProgressInsightsNoDataSchema,
]);

export type WritingV2ProgressInsightsWithHistory = Static<
  typeof WritingV2ProgressInsightsWithHistorySchema
>;
export type WritingV2ProgressInsightsNoData = Static<
  typeof WritingV2ProgressInsightsNoDataSchema
>;
export type WritingV2ProgressInsightsResponse = Static<
  typeof WritingV2ProgressInsightsResponseSchema
>;
