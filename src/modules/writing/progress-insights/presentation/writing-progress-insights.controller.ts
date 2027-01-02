import { Controller, Get, Inject, Query, Req, Res } from '@nestjs/common';
import type { FastifyReply } from 'fastify';

import { OPERATION_CATALOG } from '@/catalog/operations/operation-catalog';
import { parseRequestQuery } from '@/common/http/parsing/parse-request-query';
import {
  PROGRESS_INSIGHTS_DEFAULT_LIMIT,
  type WritingV2ProgressInsightsInput,
  WritingV2ProgressInsightsRawQuerySchema,
  type WritingV2ProgressInsightsResponse,
} from '@/contracts/writing/v2/progress-insights';
import type { DispatchResult } from '@/modules/gateway/dispatch/application/dispatcher/operation-dispatcher.port';
import {
  GRADED_PIPELINE_ENGINE,
  type GradedPipelineEnginePort,
  createGradedPipelineContext,
} from '@/modules/gateway/public/graded-pipeline';
import { GradedRequest } from '@/modules/identity/shared/presentation/access-control/graded-request.decorator';
import { RequireOperation } from '@/modules/identity/shared/presentation/access-control/require-operation.decorator';
import type { AuthenticatedRequest } from '@/modules/identity/shared/presentation/user-identity/authenticated-request';

const PROGRESS_INSIGHTS_OPERATION = 'writing.v2.progress-insights.get' as const;

/**
 * Own feature under Writing per ADR-0232: reads learner essay history and
 * summarizes progress under `writing.progress`, distinct from grading and
 * chart uploads (and keeps `grading/presentation/` within its 20-entry cap).
 */
@Controller()
@GradedRequest()
export class WritingProgressInsightsController {
  constructor(
    @Inject(GRADED_PIPELINE_ENGINE)
    private readonly gradedRequest: GradedPipelineEnginePort,
  ) {}

  @Get(OPERATION_CATALOG[PROGRESS_INSIGHTS_OPERATION].path)
  @RequireOperation(PROGRESS_INSIGHTS_OPERATION)
  async getProgressInsights(
    @Req() request: AuthenticatedRequest,
    @Query() query: unknown,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<DispatchResult<WritingV2ProgressInsightsResponse>> {
    // Parse before entering the graded pipeline so an unknown or invalid query
    // is rejected with 400 INVALID_REQUEST before admission and quota.
    const parsed = parseRequestQuery(
      WritingV2ProgressInsightsRawQuerySchema,
      query,
    );
    const input: WritingV2ProgressInsightsInput = {
      ...(parsed.task_type === undefined
        ? {}
        : { task_type: parsed.task_type }),
      limit:
        parsed.limit === undefined
          ? PROGRESS_INSIGHTS_DEFAULT_LIMIT
          : Number(parsed.limit),
    };
    return this.gradedRequest.execute(
      createGradedPipelineContext(
        request,
        reply,
        PROGRESS_INSIGHTS_OPERATION,
        () => ({ input }),
      ),
    );
  }
}
