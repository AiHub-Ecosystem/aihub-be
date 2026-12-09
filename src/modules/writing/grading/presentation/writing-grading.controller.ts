import {
  Body,
  Controller,
  HttpCode,
  Inject,
  Post,
  Req,
  Res,
} from '@nestjs/common';
import type { FastifyReply } from 'fastify';

import { OPERATION_CATALOG } from '@/catalog/operations/operation-catalog';
import { invalidRequest } from '@/common/errors/invalid-request';
import { parseRequestBody } from '@/common/http/parsing/parse-request-body';
import {
  type GradeResponse,
  GradeTask1RequestSchema,
  GradeTask2RequestSchema,
} from '@/contracts/writing/grading';
import type { DispatchResult } from '@/modules/gateway/dispatch/application/dispatcher/operation-dispatcher.port';
import {
  GRADED_PIPELINE_ENGINE,
  type GradedPipelineEnginePort,
  createGradedPipelineContext,
} from '@/modules/gateway/public/graded-pipeline';
import { GradedRequest } from '@/modules/identity/shared/presentation/access-control/graded-request.decorator';
import { RequireOperation } from '@/modules/identity/shared/presentation/access-control/require-operation.decorator';
import type { AuthenticatedRequest } from '@/modules/identity/shared/presentation/user-identity/authenticated-request';
import { isAllowedTask1ImageUrl } from '@/modules/writing/grading/domain/task1-image-url.policy';

const TASK1_OPERATION = 'writing.task1.grade' as const;
const TASK2_OPERATION = 'writing.task2.grade' as const;

/**
 * Both grading operations return the same response shape and share guard and
 * interceptor wiring, so they stay in one controller.
 */
@Controller()
@GradedRequest()
export class WritingGradingController {
  constructor(
    @Inject(GRADED_PIPELINE_ENGINE)
    private readonly gradedRequest: GradedPipelineEnginePort,
  ) {}

  @Post(OPERATION_CATALOG[TASK1_OPERATION].path)
  @HttpCode(200)
  @RequireOperation(TASK1_OPERATION)
  async gradeTask1(
    @Req() request: AuthenticatedRequest,
    @Body() body: unknown,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<DispatchResult<GradeResponse>> {
    return this.gradedRequest.execute(
      createGradedPipelineContext(request, reply, TASK1_OPERATION, () => {
        const input = parseRequestBody(GradeTask1RequestSchema, body, request);
        if (!isAllowedTask1ImageUrl(input.image_url)) {
          throw invalidRequest();
        }
        return { input };
      }),
    );
  }

  @Post(OPERATION_CATALOG[TASK2_OPERATION].path)
  @HttpCode(200)
  @RequireOperation(TASK2_OPERATION)
  async gradeTask2(
    @Req() request: AuthenticatedRequest,
    @Body() body: unknown,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<DispatchResult<GradeResponse>> {
    return this.gradedRequest.execute(
      createGradedPipelineContext(request, reply, TASK2_OPERATION, () => ({
        input: parseRequestBody(GradeTask2RequestSchema, body, request),
      })),
    );
  }
}
