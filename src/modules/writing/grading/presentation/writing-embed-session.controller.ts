import { PUBLIC_ROUTES } from '@/catalog/public-routes';
import { WRITING_EMBED_SESSION_ROUTES } from '@/catalog/public-routes/writing-embed-session-routes';
import { internalError } from '@/common/errors/app-error';
import { getRequestLifecycle } from '@/common/http/hooks/request-lifecycle.hook';
import { parseRequestBody } from '@/common/http/parsing/parse-request-body';
import { SubmitPracticeAttemptRequestSchema } from '@/contracts/writing/v2/exercises';
import type {
  WritingEmbedAttemptResponseEnvelope,
  WritingEmbedLearnerViewEnvelope,
} from '@/contracts/writing/v2/writing-embed-session';
import {
  RateLimitGuard,
  SANDBOX_EMBED_RATE_LIMIT,
} from '@/modules/gateway/admission/presentation/rate-limit.guard';
import type { AuthenticatedRequest } from '@/modules/identity/shared/presentation/user-identity/authenticated-request';
import { WritingEmbedSessions } from '@/modules/writing/grading/application/embed-session/writing-embed-sessions';
import { WritingEmbedSessionGuard } from '@/modules/writing/grading/presentation/writing-embed-session.guard';
import {
  Body,
  Controller,
  Get,
  HttpCode,
  Inject,
  Post,
  Req,
  SetMetadata,
  UseGuards,
} from '@nestjs/common';

/**
 * Every session route reaches no AI provider today, so the class-level bound is
 * the default. A provider-reaching route must opt out per handler, so forgetting
 * to choose the cap is safe (ADR-0283 decision 12).
 */
@SetMetadata(SANDBOX_EMBED_RATE_LIMIT, true)
@Controller()
@UseGuards(WritingEmbedSessionGuard, RateLimitGuard)
export class WritingEmbedSessionController {
  constructor(
    @Inject(WritingEmbedSessions)
    private readonly sessions: WritingEmbedSessions,
  ) {}

  @Get(WRITING_EMBED_SESSION_ROUTES.exercise.path)
  async exercise(
    @Req() request: AuthenticatedRequest,
  ): Promise<WritingEmbedLearnerViewEnvelope> {
    const session = request.aihubWritingEmbedSession;
    if (session === undefined) throw this.sessions.unauthorizedSession();
    return {
      data: await this.sessions.learnerView(session),
      meta: { request_id: String(request.id) },
    };
  }

  @Post(WRITING_EMBED_SESSION_ROUTES.attempts.path)
  @HttpCode(
    PUBLIC_ROUTES['writing.practiceExercises.attempts.create'].successStatus,
  )
  async submitAttempt(
    @Req() request: AuthenticatedRequest,
    @Body() body: unknown,
  ): Promise<WritingEmbedAttemptResponseEnvelope> {
    const session = request.aihubWritingEmbedSession;
    if (session === undefined) throw this.sessions.unauthorizedSession();
    const lifecycle = getRequestLifecycle(request.raw);
    if (lifecycle === undefined) {
      throw internalError('writing embed session attempt lifecycle is missing');
    }
    const timeoutMs = WRITING_EMBED_SESSION_ROUTES.attempts.timeoutMs;
    const header = request.headers['idempotency-key'];
    const data = await this.sessions.submitAttempt(session, {
      idempotencyKey: typeof header === 'string' ? header : undefined,
      requestId: String(request.id),
      signal: lifecycle.signal,
      deadlineAt: new Date(lifecycle.receivedAt.getTime() + timeoutMs),
      timeoutMs,
      body: parseRequestBody(SubmitPracticeAttemptRequestSchema, body, request),
    });
    return {
      data,
      meta: { request_id: String(request.id) },
    };
  }
}
