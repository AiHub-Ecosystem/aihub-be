import {
  Body,
  Controller,
  HttpCode,
  Inject,
  Post,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import type { FastifyReply } from 'fastify';

import { PUBLIC_ROUTES } from '@/catalog/public-routes';
import { compatibleRoutePaths } from '@/catalog/route-compatibility';
import { AppError, internalError } from '@/common/errors/app-error';
import { invalidRequest } from '@/common/errors/invalid-request';
import { parseRequestBody } from '@/common/http/parsing/parse-request-body';
import { recordRejected } from '@/common/observability/metrics/rejected-metric';
import { getAuthenticatedApiKey } from '@/common/security/authenticated-request';
import type {
  CreatePracticeSessionExerciseInput,
  PracticeSessionExerciseResponse,
} from '@/contracts/writing/v2/exercises';
import {
  type CreateWritingEmbedSessionRequest,
  CreateWritingEmbedSessionRequestSchema,
  type WritingEmbedSessionResponseEnvelope,
} from '@/contracts/writing/v2/writing-embed-session';
import {
  RATE_LIMITER,
  type RateLimiterPort,
} from '@/modules/gateway/admission/application/rate-limiter.port';
import {
  GRADED_PIPELINE_ENGINE,
  type GradedPipelineDispatchResult,
  type GradedPipelineEnginePort,
  completeGradedPipelineResponse,
  completeGradedResponse,
  createGradedPipelineContext,
  dispatchResultEvidence,
} from '@/modules/gateway/public/graded-pipeline';
import {
  rateLimitedError,
  reportStanding,
} from '@/modules/gateway/public/rate-limit';
import { resolveIdempotencyKey } from '@/modules/idempotency/public/idempotency-key';
import { ApiKeyGuard } from '@/modules/identity/api-keys/presentation/guards/api-key.guard';
import { RequireOperation } from '@/modules/identity/shared/presentation/access-control/require-operation.decorator';
import type { AuthenticatedRequest } from '@/modules/identity/shared/presentation/user-identity/authenticated-request';
import { UserIdentityGuard } from '@/modules/identity/shared/presentation/user-identity/user-identity.guard';
import { addMeteringEvidence } from '@/modules/metering/public/metering-evidence';
import {
  METERING_FINALIZER,
  type MeteringFinalizerPort,
} from '@/modules/metering/public/metering-finalizer';
import { deriveEmbedSessionUuid } from '@/modules/writing/grading/application/embed-session/writing-embed-session-uuid';
import { WritingEmbedSessions } from '@/modules/writing/grading/application/embed-session/writing-embed-sessions';
import {
  WRITING_PRACTICE_EXERCISE_SNAPSHOTS,
  type WritingPracticeExerciseSnapshots,
} from '@/modules/writing/grading/application/writing-practice-exercise.service';
import {
  isAllowedWritingChartImageUrl,
  isValidWritingExerciseError,
} from '@/modules/writing/grading/domain/writing-exercise-request.policy';
import { ownerOf } from '@/modules/writing/grading/presentation/writing-practice-owner';

const SESSION_EXERCISE_CREATE =
  'writing.v2.practice-sessions.micro-exercises.create' as const;

type NewExerciseEmbedSessionRequest = Extract<
  CreateWritingEmbedSessionRequest,
  { readonly topic: string }
>;

@Controller()
@UseGuards(ApiKeyGuard, UserIdentityGuard)
export class CreateWritingEmbedSessionController {
  constructor(
    @Inject(WritingEmbedSessions)
    private readonly sessions: WritingEmbedSessions,
    @Inject(GRADED_PIPELINE_ENGINE)
    private readonly gradedRequest: GradedPipelineEnginePort,
    @Inject(WRITING_PRACTICE_EXERCISE_SNAPSHOTS)
    private readonly practiceSnapshots: WritingPracticeExerciseSnapshots,
    @Inject(RATE_LIMITER)
    private readonly rateLimiter: RateLimiterPort,
    @Inject(METERING_FINALIZER)
    private readonly metering: MeteringFinalizerPort,
  ) {}

  @Post(compatibleRoutePaths('writing.embedSessions.create'))
  @RequireOperation(SESSION_EXERCISE_CREATE)
  @HttpCode(PUBLIC_ROUTES['writing.embedSessions.create'].successStatus)
  async create(
    @Req() request: AuthenticatedRequest,
    @Body() body: unknown,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<WritingEmbedSessionResponseEnvelope> {
    const parsed = parseRequestBody(
      CreateWritingEmbedSessionRequestSchema,
      body,
      request,
    );
    if (!('exercise_id' in parsed)) {
      return await this.createNewExercise(request, reply, parsed);
    }

    // Consume the Organization rate limit directly here rather than via
    // @UseGuards(RateLimitGuard), so the new-exercise form is counted once
    // inside GradedPipelineEngine instead of twice.
    const authenticated = getAuthenticatedApiKey(request);
    const rateDecision = await this.rateLimiter.consume({
      organizationId: authenticated.organizationId,
      apiKeyId: authenticated.apiKeyId,
      rateLimitRpm: authenticated.rateLimitRpm,
      ...(authenticated.sandboxRateLimitRpm === undefined
        ? {}
        : { sandboxRateLimitRpm: authenticated.sandboxRateLimitRpm }),
    });
    reportStanding(reply, rateDecision.standing);
    if (!rateDecision.allowed) {
      recordRejected('rate_limit');
      throw rateLimitedError(rateDecision.retryAfterMs);
    }

    const apiKeyHash = request.aihubApiKeyHash;
    if (apiKeyHash === undefined) {
      throw new AppError({
        code: 'FORBIDDEN',
        message: 'An API key is required to create a Writing embed session',
        retryable: false,
      });
    }
    const data = await this.sessions.create({
      owner: ownerOf(request),
      apiKeyHash,
      exerciseId: parsed.exercise_id,
      ...(parsed.parent_origin === undefined
        ? {}
        : { parentOrigin: parsed.parent_origin }),
    });
    return { data, meta: { request_id: String(request.id) } };
  }

  private async createNewExercise(
    request: AuthenticatedRequest,
    reply: FastifyReply,
    parsed: NewExerciseEmbedSessionRequest,
  ): Promise<WritingEmbedSessionResponseEnvelope> {
    const apiKeyHash = request.aihubApiKeyHash;
    if (apiKeyHash === undefined) {
      throw new AppError({
        code: 'FORBIDDEN',
        message: 'An API key is required to create a Writing embed session',
        retryable: false,
      });
    }

    const owner = ownerOf(request);
    // Validate the feature flag, parent origin, chart host, request policy,
    // and Idempotency-Key before the graded pipeline runs so refusals spend
    // nothing and never dispatch.
    const target = await this.sessions.prepareCreate(
      owner,
      parsed.parent_origin,
    );
    if (
      parsed.reference?.image_url !== undefined &&
      parsed.reference.image_url !== null &&
      !isAllowedWritingChartImageUrl(parsed.reference.image_url)
    ) {
      throw invalidRequest(
        undefined,
        { 'reference.image_url': 'must use the AIHUB chart host' },
        'writing-embed-reference-image-url',
      );
    }
    if (
      !isValidWritingExerciseError(parsed.writing_task, {
        criterion: parsed.criterion,
        ...parsed.reference,
      })
    ) {
      throw invalidRequest();
    }

    const rawIdempotencyKey = request.headers['idempotency-key'];
    if (typeof rawIdempotencyKey !== 'string') {
      throw invalidRequest(
        undefined,
        { 'Idempotency-Key': 'is required for the new-exercise form' },
        'writing-embed-idempotency-key',
      );
    }
    const idempotencyKey = resolveIdempotencyKey(
      SESSION_EXERCISE_CREATE,
      rawIdempotencyKey,
    );
    if (idempotencyKey === undefined) {
      throw invalidRequest(
        undefined,
        { 'Idempotency-Key': 'is required for the new-exercise form' },
        'writing-embed-idempotency-key',
      );
    }

    const reference =
      parsed.reference === undefined
        ? undefined
        : {
            prompt: parsed.reference.prompt,
            question_type: parsed.reference.question_type,
            ...(parsed.reference.image_url === undefined
              ? {}
              : { image_url: parsed.reference.image_url }),
            comments: parsed.reference.comments,
          };
    const sessionId = deriveEmbedSessionUuid({
      environment: owner.environment,
      organizationId: owner.organizationId,
      endUserId: owner.endUserId,
      idempotencyKey,
      topic: parsed.topic,
      writingTask: parsed.writing_task,
      criterion: parsed.criterion,
      errorCode: parsed.error_code,
      ...(reference === undefined
        ? {}
        : {
            reference: {
              prompt: reference.prompt,
              questionType: reference.question_type,
              ...(reference.image_url === undefined
                ? {}
                : { imageUrl: reference.image_url }),
              comments: reference.comments,
            },
          }),
    });

    const input: CreatePracticeSessionExerciseInput = {
      session_id: sessionId,
      exercise_index: 1,
      topic: parsed.topic,
      writing_task: parsed.writing_task,
      criterion: parsed.criterion,
      error_code: parsed.error_code,
      ...(reference === undefined ? {} : { reference }),
    };

    const startedAt = performance.now();
    let result:
      | GradedPipelineDispatchResult<PracticeSessionExerciseResponse>
      | undefined;
    try {
      result = await this.gradedRequest.execute(
        createGradedPipelineContext(
          request,
          reply,
          SESSION_EXERCISE_CREATE,
          () => ({ input }),
          undefined,
          (preparedInput) =>
            this.practiceSnapshots.hooksFor(owner, preparedInput),
        ),
      );
      // Record dispatch evidence before issuing the session so a failure in
      // issueForExercise still leaves the right billing/replay evidence for
      // HttpExceptionFilter.
      addMeteringEvidence(request, dispatchResultEvidence(result));

      // Issue the token only after the pipeline commits the exercise result, so
      // a token is never stored in the idempotency record.
      const exercise = result.data;
      const exerciseId = exercise.meta['exercise_id'];
      if (typeof exerciseId !== 'string') {
        throw internalError('practice session result is missing exercise_id');
      }
      const data = await this.sessions.issueForExercise({
        owner,
        apiKeyHash,
        exerciseId,
        target,
      });
      await completeGradedResponse({
        request,
        reply,
        result,
        metering: this.metering,
        httpStatus: PUBLIC_ROUTES['writing.embedSessions.create'].successStatus,
        startedAt,
      });
      return { data, meta: { request_id: String(request.id) } };
    } finally {
      await completeGradedPipelineResponse(result);
    }
  }
}
