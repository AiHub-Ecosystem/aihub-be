import { WRITING_EMBED_SESSION_ROUTES } from '@/catalog/public-routes/writing-embed-session-routes';
import type { WritingEmbedLearnerViewEnvelope } from '@/contracts/writing/v2/writing-embed-session';
import { RateLimitGuard } from '@/modules/gateway/admission/presentation/rate-limit.guard';
import type { AuthenticatedRequest } from '@/modules/identity/shared/presentation/user-identity/authenticated-request';
import { WritingEmbedSessions } from '@/modules/writing/grading/application/embed-session/writing-embed-sessions';
import { WritingEmbedSessionGuard } from '@/modules/writing/grading/presentation/writing-embed-session.guard';
import { Controller, Get, Inject, Req, UseGuards } from '@nestjs/common';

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
}
