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

import { WRITING_EMBED_SESSION_ROUTES } from '@/catalog/public-routes/writing-embed-session-routes';
import { requestDurationMs } from '@/common/http/hooks/request-timing.hook';
import { parseRequestBody } from '@/common/http/parsing/parse-request-body';
import { isRequestId } from '@/common/request-context/request-id';
import { getAuthenticatedApiKey } from '@/common/security/authenticated-request';
import {
  StoredExerciseGradeRequestSchema,
  type StoredPracticeGradeResponse,
} from '@/contracts/writing/v2/practice-grades';
import type { WritingEmbedGradeResponseEnvelope } from '@/contracts/writing/v2/writing-embed-session';
import {
  GRADED_PIPELINE_ENGINE,
  type GradedPipelineDispatchResult,
  type GradedPipelineEnginePort,
  completeGradedPipelineResponse,
  createGradedPipelineContext,
  dispatchResultEvidence,
} from '@/modules/gateway/public/graded-pipeline';
import type { AuthenticatedRequest } from '@/modules/identity/shared/presentation/user-identity/authenticated-request';
import { completeRequestMetering } from '@/modules/metering/public/metering-completion';
import {
  addMeteringEvidence,
  getMeteringEvidence,
  openMeteringEvidence,
} from '@/modules/metering/public/metering-evidence';
import {
  METERING_FINALIZER,
  type MeteringFinalizerPort,
} from '@/modules/metering/public/metering-finalizer';
import { WritingEmbedSessionGrades } from '@/modules/writing/grading/application/embed-session/writing-embed-session-grades';
import { WritingEmbedSessions } from '@/modules/writing/grading/application/embed-session/writing-embed-sessions';
import { WritingEmbedSessionGuard } from '@/modules/writing/grading/presentation/writing-embed-session.guard';

const STORED_GRADE = 'writing.practiceExercises.grades.create' as const;

/**
 * Separate from WritingEmbedSessionController so this route omits
 * RateLimitGuard: GradedPipelineEngine consumes the Organization rate limit
 * once (keeping Sandbox's 5-RPM cap per ADR-0283 decision 12) and this
 * controller returns the minimal session envelope directly.
 */
@Controller()
@UseGuards(WritingEmbedSessionGuard)
export class WritingEmbedSessionGradeController {
  constructor(
    @Inject(WritingEmbedSessions)
    private readonly sessions: WritingEmbedSessions,
    @Inject(WritingEmbedSessionGrades)
    private readonly sessionGrades: WritingEmbedSessionGrades,
    @Inject(GRADED_PIPELINE_ENGINE)
    private readonly gradedRequest: GradedPipelineEnginePort,
    @Inject(METERING_FINALIZER)
    private readonly metering: MeteringFinalizerPort,
  ) {}

  @Post(WRITING_EMBED_SESSION_ROUTES.grades.path)
  @HttpCode(200)
  async grade(
    @Req() request: AuthenticatedRequest,
    @Body() body: unknown,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<WritingEmbedGradeResponseEnvelope> {
    const startedAt = performance.now();
    const session = request.aihubWritingEmbedSession;
    if (session === undefined) throw this.sessions.unauthorizedSession();

    const authenticated = getAuthenticatedApiKey(request);
    request.aihubIdentity = {
      userId: session.endUserId,
      organizationId: session.organizationId,
      scopes: [],
      mode: 'declared_id',
    };
    openMeteringEvidence(request, {
      operation: STORED_GRADE,
      organizationId: authenticated.organizationId,
      apiKeyId: authenticated.apiKeyId,
      environment: authenticated.environment,
    });

    const gradeBody = parseRequestBody(
      StoredExerciseGradeRequestSchema,
      body,
      request,
    );
    let result:
      | GradedPipelineDispatchResult<StoredPracticeGradeResponse>
      | undefined;
    try {
      result = await this.sessionGrades.execute(
        {
          session,
          idempotencyKey: request.headers['idempotency-key'],
          questionNo: gradeBody.question_no,
          userAnswer: gradeBody.user_answer,
        },
        async (scopedKey, dispatchInput, resultHooks) =>
          this.gradedRequest.execute(
            createGradedPipelineContext(
              request,
              reply,
              STORED_GRADE,
              () => ({ input: dispatchInput }),
              undefined,
              () => resultHooks,
              { idempotencyKey: scopedKey },
            ),
          ),
      );
      addMeteringEvidence(request, dispatchResultEvidence(result));
      if (result.idempotentReplay === true) {
        reply.header('Idempotent-Replay', 'true');
      }
      if (isRequestId(request.id)) {
        await completeRequestMetering(
          getMeteringEvidence(request),
          this.metering,
          {
            requestId: request.id,
            outcome: 'success',
            httpStatus: 200,
            totalMs: requestDurationMs(
              request.raw,
              performance.now() - startedAt,
            ),
          },
        );
      }
      return {
        data: {
          grade_id: result.data.grade_id,
          exercise_id: result.data.exercise_id,
          question_no: result.data.question_no,
          score: result.data.score,
          feedback: result.data.feedback,
          created_at: result.data.created_at,
        },
        meta: { request_id: String(request.id) },
      };
    } finally {
      await completeGradedPipelineResponse(result);
    }
  }
}
