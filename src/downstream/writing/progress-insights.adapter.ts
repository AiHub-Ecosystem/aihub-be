import { type Static, Type } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';

import { OPERATION_CATALOG } from '@/catalog/operations/operation-catalog';
import { isRecord } from '@/common/is-record';
import {
  ProgressAnalysisScopeSchema,
  ProgressChangeSchema,
  ProgressCriterionSchema,
  ProgressInsightTypeSchema,
  ProgressNoDataTaskTypeSchema,
  ProgressScopeCriterionSchema,
  type ProgressTaskType,
  ProgressTrendSchema,
  ProgressWeaknessEvidenceTypeSchema,
  ProgressWeaknessSchema,
  type WritingV2ProgressInsightsNoData,
  WritingV2ProgressInsightsResponseSchema,
  type WritingV2ProgressInsightsWithHistory,
} from '@/contracts/writing/v2/progress-insights';
import { contractViolation } from '@/downstream/contract-violation';
import type { DownstreamAdapterFor } from '@/downstream/downstream-adapter';
import type { DownstreamRequest } from '@/downstream/downstream.types';
import { stripControlCharacters } from '@/downstream/model-text';
import { assertPublicContract } from '@/downstream/public-contract';
import { parseWritingV3ProviderError } from './v3/writing-v3-error.adapter';
import { writingV3IdentityHeaders } from './v3/writing-v3-grade.adapters';

const PROGRESS_OPERATION = 'writing.v2.progress-insights.get' as const;

// Provider schemas intentionally omit `additionalProperties: false` so unknown
// fields added by AI Writing are ignored rather than breaking callers; known
// fields are validated strictly and copied out field by field below.
const ProviderTaskLabelSchema = Type.Union([
  Type.Literal('Task 1'),
  Type.Literal('Task 2'),
]);

const ProviderAnalysisScopeSchema = Type.Object(
  {
    total_graded_essays: Type.Integer({ minimum: 0 }),
    baseline_window: Type.Integer({ minimum: 0 }),
    baseline_sample_size: Type.Integer({ minimum: 0 }),
    trend_min_sample: Type.Integer({ minimum: 0 }),
    weakness_window: Type.Integer({ minimum: 0 }),
  },
  { additionalProperties: true },
);

const ProviderSummarySchema = Type.Object(
  {
    headline: Type.String(),
    insights: Type.Array(
      Type.Object(
        {
          type: ProgressInsightTypeSchema,
          title: Type.String(),
          body: Type.String(),
          criterion: ProgressScopeCriterionSchema,
          evidence_refs: Type.Array(Type.String()),
        },
        { additionalProperties: true },
      ),
    ),
    grounding_note: Type.String(),
  },
  { additionalProperties: true },
);

const ProviderWithHistoryDataSchema = Type.Object(
  {
    current_essay: Type.Object(
      {
        essay_id: Type.String(),
        question: Type.String(),
        task_type: ProviderTaskLabelSchema,
        graded_at: Type.String(),
        sequence_number: Type.Integer({ minimum: 0 }),
      },
      { additionalProperties: true },
    ),
    analysis_scope: ProviderAnalysisScopeSchema,
    score_summary: Type.Object(
      {
        current_overall: Type.Number(),
        baseline_overall: Type.Number(),
        delta_overall: Type.Number(),
        change: ProgressChangeSchema,
        trend: ProgressTrendSchema,
        trend_basis: Type.String(),
      },
      { additionalProperties: true },
    ),
    historical_comparison: Type.Array(
      Type.Object(
        {
          criterion: ProgressCriterionSchema,
          display_name: Type.String(),
          current_score: Type.Number(),
          baseline_score: Type.Number(),
          delta: Type.Number(),
          change: ProgressChangeSchema,
          trend: ProgressTrendSchema,
        },
        { additionalProperties: true },
      ),
    ),
    timeline: Type.Array(
      Type.Object(
        {
          essay_id: Type.String(),
          graded_at: Type.String(),
          scores: Type.Object(
            {
              OVERALL: Type.Number(),
              TR_TA: Type.Number(),
              CC: Type.Number(),
              LR: Type.Number(),
              GRA: Type.Number(),
            },
            { additionalProperties: true },
          ),
          is_current: Type.Boolean(),
          is_outlier: Type.Boolean(),
        },
        { additionalProperties: true },
      ),
    ),
    trend_details: Type.Array(
      Type.Object(
        {
          criterion: ProgressScopeCriterionSchema,
          sample_size: Type.Integer({ minimum: 0 }),
          classification: ProgressTrendSchema,
          excluded_essay_ids: Type.Array(Type.String()),
        },
        { additionalProperties: true },
      ),
    ),
    weaknesses: Type.Array(
      Type.Object(
        {
          ...ProgressWeaknessSchema.properties,
          weakness_id: Type.String(),
          title: Type.String(),
          evidence: Type.Array(
            Type.Object(
              {
                type: ProgressWeaknessEvidenceTypeSchema,
                text: Type.String(),
                source_essay_ids: Type.Array(Type.String()),
              },
              { additionalProperties: true },
            ),
          ),
        },
        { additionalProperties: true },
      ),
    ),
    progress_summary: ProviderSummarySchema,
  },
  { additionalProperties: true },
);

const ProviderNoDataSchema = Type.Object(
  {
    status: Type.Literal('NO_DATA'),
    user_id: Type.String(),
    task_type: ProgressNoDataTaskTypeSchema,
    total_graded_essays: Type.Integer({ minimum: 0 }),
    current_essay: Type.Null(),
    analysis_scope: ProviderAnalysisScopeSchema,
    score_summary: Type.Null(),
    historical_comparison: Type.Array(Type.Unknown(), { maxItems: 0 }),
    timeline: Type.Array(Type.Unknown(), { maxItems: 0 }),
    trend_details: Type.Array(Type.Unknown(), { maxItems: 0 }),
    weaknesses: Type.Array(Type.Unknown(), { maxItems: 0 }),
    progress_summary: ProviderSummarySchema,
  },
  { additionalProperties: true },
);

type ProviderAnalysisScope = Static<typeof ProviderAnalysisScopeSchema>;
type ProviderSummary = Static<typeof ProviderSummarySchema>;

function mapTaskType(label: 'Task 1' | 'Task 2'): ProgressTaskType {
  return label === 'Task 1' ? 'task_1' : 'task_2';
}

function mapAnalysisScope(
  scope: ProviderAnalysisScope,
): Static<typeof ProgressAnalysisScopeSchema> {
  return {
    total_graded_essays: scope.total_graded_essays,
    baseline_window: scope.baseline_window,
    baseline_sample_size: scope.baseline_sample_size,
    trend_min_sample: scope.trend_min_sample,
    weakness_window: scope.weakness_window,
  };
}

function mapSummary(
  summary: ProviderSummary,
): WritingV2ProgressInsightsWithHistory['progress_summary'] {
  return {
    headline: summary.headline,
    insights: summary.insights.map((insight) => ({
      type: insight.type,
      title: insight.title,
      body: insight.body,
      criterion: insight.criterion,
      evidence_refs: [...insight.evidence_refs],
    })),
    grounding_note: summary.grounding_note,
  };
}

function firstMismatchPath(
  schema: typeof ProviderNoDataSchema | typeof ProviderWithHistoryDataSchema,
  data: unknown,
): string {
  return Value.Errors(schema, data).First()?.path ?? '/';
}

export function parseProgressInsightsResponse(
  rawBody: unknown,
): WritingV2ProgressInsightsWithHistory | WritingV2ProgressInsightsNoData {
  const cleaned = stripControlCharacters(rawBody);
  if (
    !isRecord(cleaned) ||
    cleaned['success'] !== true ||
    !isRecord(cleaned['data'])
  ) {
    throw contractViolation('response is missing a successful data object');
  }

  const data = cleaned['data'];
  let result:
    | WritingV2ProgressInsightsWithHistory
    | WritingV2ProgressInsightsNoData;

  if (data['status'] === 'NO_DATA') {
    if (!Value.Check(ProviderNoDataSchema, data)) {
      throw contractViolation(
        `progress insights NO_DATA response does not match schema at ${firstMismatchPath(ProviderNoDataSchema, data)}`,
      );
    }
    result = {
      status: 'NO_DATA',
      user_id: data.user_id,
      task_type: data.task_type,
      total_graded_essays: data.total_graded_essays,
      current_essay: null,
      analysis_scope: mapAnalysisScope(data.analysis_scope),
      score_summary: null,
      historical_comparison: [],
      timeline: [],
      trend_details: [],
      weaknesses: [],
      progress_summary: mapSummary(data.progress_summary),
    };
  } else {
    if (!Value.Check(ProviderWithHistoryDataSchema, data)) {
      throw contractViolation(
        `progress insights response does not match schema at ${firstMismatchPath(ProviderWithHistoryDataSchema, data)}`,
      );
    }
    result = {
      current_essay: {
        essay_id: data.current_essay.essay_id,
        question: data.current_essay.question,
        task_type: mapTaskType(data.current_essay.task_type),
        graded_at: data.current_essay.graded_at,
        sequence_number: data.current_essay.sequence_number,
      },
      analysis_scope: mapAnalysisScope(data.analysis_scope),
      score_summary: {
        current_overall: data.score_summary.current_overall,
        baseline_overall: data.score_summary.baseline_overall,
        delta_overall: data.score_summary.delta_overall,
        change: data.score_summary.change,
        trend: data.score_summary.trend,
        trend_basis: data.score_summary.trend_basis,
      },
      historical_comparison: data.historical_comparison.map((item) => ({
        criterion: item.criterion,
        display_name: item.display_name,
        current_score: item.current_score,
        baseline_score: item.baseline_score,
        delta: item.delta,
        change: item.change,
        trend: item.trend,
      })),
      timeline: data.timeline.map((entry) => ({
        essay_id: entry.essay_id,
        graded_at: entry.graded_at,
        scores: {
          OVERALL: entry.scores.OVERALL,
          TR_TA: entry.scores.TR_TA,
          CC: entry.scores.CC,
          LR: entry.scores.LR,
          GRA: entry.scores.GRA,
        },
        is_current: entry.is_current,
        is_outlier: entry.is_outlier,
      })),
      trend_details: data.trend_details.map((detail) => ({
        criterion: detail.criterion,
        sample_size: detail.sample_size,
        classification: detail.classification,
        excluded_essay_ids: [...detail.excluded_essay_ids],
      })),
      weaknesses: data.weaknesses.map((weakness) => ({
        weakness_id: weakness.weakness_id,
        title: weakness.title,
        criterion: weakness.criterion,
        lifecycle: weakness.lifecycle,
        academic_priority: weakness.academic_priority,
        rank: weakness.rank,
        occurrence_count: weakness.occurrence_count,
        window_size: weakness.window_size,
        frequency: weakness.frequency,
        consecutive_absent_count: weakness.consecutive_absent_count,
        evidence: weakness.evidence.map((evidence) => ({
          type: evidence.type,
          text: evidence.text,
          source_essay_ids: [...evidence.source_essay_ids],
        })),
      })),
      progress_summary: mapSummary(data.progress_summary),
    };
  }

  assertPublicContract(WritingV2ProgressInsightsResponseSchema, result);
  return result;
}

export const writingProgressInsightsAdapter: DownstreamAdapterFor<
  typeof PROGRESS_OPERATION
> = {
  operation: PROGRESS_OPERATION,
  downstream: 'ai-writing',

  buildRequest(input, context): DownstreamRequest {
    const params = new URLSearchParams();
    if (input.task_type !== undefined) {
      params.set('task_type', input.task_type);
    }
    params.set('limit', String(input.limit));
    return {
      method: 'GET',
      path: `${OPERATION_CATALOG[PROGRESS_OPERATION].downstreamPath}?${params.toString()}`,
      headers: writingV3IdentityHeaders(context),
    };
  },

  parseResponse: (response) => parseProgressInsightsResponse(response.body),
  parseError: parseWritingV3ProviderError,
};
