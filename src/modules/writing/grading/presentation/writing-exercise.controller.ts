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
import { parseRequestParams } from '@/common/http/parsing/parse-request-params';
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
import {
  StoredExerciseGradePathSchema,
  StoredExerciseGradeRequestSchema,
  type StoredPracticeGradeProviderResult,
} from '@/contracts/writing/v2/practice-grades';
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
  RecordWritingPracticeGrade,
  type StoredGradeInput,
  deriveStoredGradeRecord,
  requireStoredGradeResult,
} from '@/modules/writing/grading/application/record-writing-practice-grade';
import { resolveStoredExerciseGradeInput } from '@/modules/writing/grading/application/stored-exercise-grade';
import {
  WRITING_PRACTICE_EXERCISE_SNAPSHOTS,
  WritingPracticeExerciseSnapshots,
} from '@/modules/writing/grading/application/writing-practice-exercise.service';
import { WRITING_PRACTICE_GRADE_RECORDS } from '@/modules/writing/grading/application/writing-practice-grade.port';
import {
  isValidWritingExerciseError,
  isValidWritingExerciseImage,
} from '@/modules/writing/grading/domain/writing-exercise-request.policy';
import type { WritingPracticeExerciseOwner } from '@/modules/writing/grading/domain/writing-practice-exercise';

const MICRO_CREATE = 'writing.v2.micro-exercises.create' as const;
const SESSION_EXERCISE_CREATE =
  'writing.v2.practice-sessions.micro-exercises.create' as const;
const LONG_CREATE = 'writing.v2.long-writing-exercises.create' as const;
const MICRO_GRADE = 'writing.v2.micro-exercises.grade' as const;
const STORED_GRADE =
  'writing.v2.practice-sessions.micro-exercises.grade' as const;

function ownerOf(request: AuthenticatedRequest): WritingPracticeExerciseOwner {
  const authenticated = getAuthenticatedApiKey(request);
  const identity = request.aihubIdentity;
  if (identity === undefined) {
    throw internalError('writing practice grade identity is missing');
  }
  return {
    environment: authenticated.environment,
    organizationId: authenticated.organizationId,
    endUserId: identity.userId,
  };
}

@Controller()
@GradedRequest()
export class WritingExerciseController {
  constructor(
    @Inject(GRADED_PIPELINE_ENGINE)
    private readonly gradedRequest: GradedPipelineEnginePort,
    @Inject(WRITING_PRACTICE_EXERCISE_SNAPSHOTS)
    private readonly practiceSnapshots: WritingPracticeExerciseSnapshots,
    @Inject(WRITING_PRACTICE_GRADE_RECORDS)
    private readonly practiceGradeRecords: RecordWritingPracticeGrade,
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

  @Post(
    OPERATION_CATALOG[STORED_GRADE].path.replace(
      '{exercise_id}',
      ':exercise_id',
    ),
  )
  @HttpCode(200)
  @RequireOperation(STORED_GRADE)
  async gradeStored(
    @Req() request: AuthenticatedRequest,
    @Param() params: unknown,
    @Body() body: unknown,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<DispatchResult<StoredPracticeGradeProviderResult>> {
    const idempotencyKey = request.headers['idempotency-key'];
    if (typeof idempotencyKey !== 'string') {
      throw internalError('Writing grade idempotency key is missing');
    }
    let gradeInput: StoredGradeInput | undefined;
    try {
      return await this.gradedRequest.execute(
        createGradedPipelineContext(
          request,
          reply,
          STORED_GRADE,
          async () => {
            const { exercise_id } = parseRequestParams(
              StoredExerciseGradePathSchema,
              params,
            );
            const gradeBody = parseRequestBody(
              StoredExerciseGradeRequestSchema,
              body,
              request,
            );
            const owner = ownerOf(request);
            const grade_request = await resolveStoredExerciseGradeInput(
              this.practiceSnapshots,
              owner,
              exercise_id,
              gradeBody,
            );
            gradeInput = {
              owner,
              exerciseId: exercise_id,
              questionNo: gradeBody.question_no,
              userAnswer: gradeBody.user_answer,
              idempotencyKey,
            };
            const record = deriveStoredGradeRecord({
              owner,
              exerciseId: exercise_id,
              questionNo: gradeBody.question_no,
              userAnswer: gradeBody.user_answer,
              idempotencyKey,
            });
            return {
              input: {
                exercise_id,
                question_no: gradeBody.question_no,
                user_answer: gradeBody.user_answer,
                grade_request,
                grade_id: record.gradeId,
                answer_sha256: record.answerSha256,
              },
            };
          },
          undefined,
          () => {
            if (gradeInput === undefined) {
              throw internalError('stored grade input is missing');
            }
            const recorded = gradeInput;
            return {
              completionWrite: (result) => async (transaction: unknown) =>
                this.practiceGradeRecords.succeed(
                  transaction,
                  recorded,
                  deriveStoredGradeRecord(recorded),
                  requireStoredGradeResult(result),
                ),
            };
          },
        ),
      );
    } catch (error) {
      // ADR-0254 decision 15: a provider soft fail or failure still leaves a
      // failed grade with safe structured evidence, and the error is rethrown
      // unchanged for the normal error envelope. A refusal before dispatch
      // (ownership, type, question, limit) records nothing.
      if (gradeInput !== undefined) {
        await this.practiceGradeRecords.fail(
          gradeInput,
          deriveStoredGradeRecord(gradeInput),
          error,
        );
      }
      throw error;
    }
  }
}
