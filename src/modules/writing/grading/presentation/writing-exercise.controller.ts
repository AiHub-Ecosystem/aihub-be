import {
  Body,
  Controller,
  HttpCode,
  Inject,
  Param,
  Post,
  Req,
  Res,
} from '@nestjs/common';
import type { FastifyReply } from 'fastify';

import { OPERATION_CATALOG } from '@/catalog/operations/operation-catalog';
import { internalError } from '@/common/errors/app-error';
import { invalidRequest } from '@/common/errors/invalid-request';
import { parseRequestBody } from '@/common/http/parsing/parse-request-body';
import { parseRequestQuery } from '@/common/http/parsing/parse-request-query';
import {
  CreateLongWritingExerciseRequestSchema,
  CreateMicroExerciseRequestSchema,
  CreatePracticeSessionExerciseRequestSchema,
  GradeMicroExerciseRequestSchema,
  type LongWritingExerciseResponse,
  type MicroExerciseGradeResponse,
  type MicroExerciseResponse,
  type PracticeSessionExerciseResponse,
  WritingPracticeSessionPathSchema,
} from '@/contracts/writing/v2/exercises';
import type { DispatchResult } from '@/modules/gateway/dispatch/application/dispatcher/operation-dispatcher.port';
import {
  GRADED_PIPELINE_ENGINE,
  type GradedPipelineEnginePort,
  createGradedPipelineContext,
} from '@/modules/gateway/public/graded-pipeline';
import { GradedRequest } from '@/modules/identity/shared/presentation/access-control/graded-request.decorator';
import { RequireOperation } from '@/modules/identity/shared/presentation/access-control/require-operation.decorator';
import {
  type AuthenticatedRequest,
  getAuthenticatedApiKey,
} from '@/modules/identity/shared/presentation/user-identity/authenticated-request';
import {
  WRITING_PRACTICE_EXERCISE_SNAPSHOTS,
  WritingPracticeExerciseSnapshots,
} from '@/modules/writing/grading/application/writing-practice-exercise.service';
import {
  isValidWritingExerciseError,
  isValidWritingExerciseImage,
} from '@/modules/writing/grading/domain/writing-exercise-request.policy';

const MICRO_CREATE = 'writing.v2.micro-exercises.create' as const;
const SESSION_EXERCISE_CREATE =
  'writing.v2.practice-sessions.micro-exercises.create' as const;
const LONG_CREATE = 'writing.v2.long-writing-exercises.create' as const;
const MICRO_GRADE = 'writing.v2.micro-exercises.grade' as const;

@Controller()
@GradedRequest()
export class WritingExerciseController {
  constructor(
    @Inject(GRADED_PIPELINE_ENGINE)
    private readonly gradedRequest: GradedPipelineEnginePort,
    @Inject(WRITING_PRACTICE_EXERCISE_SNAPSHOTS)
    private readonly practiceSnapshots: WritingPracticeExerciseSnapshots,
  ) {}

  @Post(OPERATION_CATALOG[MICRO_CREATE].path)
  @HttpCode(200)
  @RequireOperation(MICRO_CREATE)
  async createMicro(
    @Req() request: AuthenticatedRequest,
    @Body() body: unknown,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<DispatchResult<MicroExerciseResponse>> {
    return this.gradedRequest.execute(
      createGradedPipelineContext(request, reply, MICRO_CREATE, () => {
        const input = parseRequestBody(
          CreateMicroExerciseRequestSchema,
          body,
          request,
        );
        if (!isValidWritingExerciseError(input.writing_task, input)) {
          throw invalidRequest();
        }
        return { input };
      }),
    );
  }

  @Post(
    OPERATION_CATALOG[SESSION_EXERCISE_CREATE].path.replace(
      '{session_id}',
      ':session_id',
    ),
  )
  @HttpCode(200)
  @RequireOperation(SESSION_EXERCISE_CREATE)
  async createPracticeSessionExercise(
    @Req() request: AuthenticatedRequest,
    @Param() params: unknown,
    @Body() body: unknown,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<DispatchResult<PracticeSessionExerciseResponse>> {
    return this.gradedRequest.execute(
      createGradedPipelineContext(
        request,
        reply,
        SESSION_EXERCISE_CREATE,
        () => {
          const { session_id } = parseRequestQuery(
            WritingPracticeSessionPathSchema,
            params,
          );
          const input = parseRequestBody(
            CreatePracticeSessionExerciseRequestSchema,
            body,
            request,
          );
          if (
            !isValidWritingExerciseError(input.writing_task, {
              criterion: input.criterion,
              ...input.reference,
            })
          ) {
            throw invalidRequest();
          }
          return { input: { ...input, session_id: session_id.toLowerCase() } };
        },
        undefined,
        (input) => {
          const authenticated = getAuthenticatedApiKey(request);
          const identity = request.aihubIdentity;
          if (identity === undefined) {
            throw internalError(
              'writing practice exercise identity is missing',
            );
          }
          return this.practiceSnapshots.hooksFor(
            {
              environment: authenticated.environment,
              organizationId: authenticated.organizationId,
              endUserId: identity.userId,
            },
            input,
          );
        },
      ),
    );
  }

  @Post(OPERATION_CATALOG[LONG_CREATE].path)
  @HttpCode(200)
  @RequireOperation(LONG_CREATE)
  async createLongWriting(
    @Req() request: AuthenticatedRequest,
    @Body() body: unknown,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<DispatchResult<LongWritingExerciseResponse>> {
    return this.gradedRequest.execute(
      createGradedPipelineContext(request, reply, LONG_CREATE, () => {
        const input = parseRequestBody(
          CreateLongWritingExerciseRequestSchema,
          body,
          request,
        );
        if (
          input.errors.some(
            (error) => !isValidWritingExerciseError(input.writing_task, error),
          )
        ) {
          throw invalidRequest();
        }
        return { input };
      }),
    );
  }

  @Post(OPERATION_CATALOG[MICRO_GRADE].path)
  @HttpCode(200)
  @RequireOperation(MICRO_GRADE)
  async gradeMicro(
    @Req() request: AuthenticatedRequest,
    @Body() body: unknown,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<DispatchResult<MicroExerciseGradeResponse>> {
    return this.gradedRequest.execute(
      createGradedPipelineContext(request, reply, MICRO_GRADE, () => {
        const input = parseRequestBody(
          GradeMicroExerciseRequestSchema,
          body,
          request,
        );
        if (!isValidWritingExerciseImage(input.question_image)) {
          throw invalidRequest();
        }
        return { input };
      }),
    );
  }
}
