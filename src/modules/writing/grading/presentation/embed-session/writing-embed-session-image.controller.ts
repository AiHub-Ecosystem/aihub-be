import {
  Controller,
  Get,
  Inject,
  Param,
  Req,
  Res,
  SetMetadata,
  UseGuards,
} from '@nestjs/common';
import { Type } from '@sinclair/typebox';
import type { FastifyReply } from 'fastify';

import { WRITING_EMBED_SESSION_ROUTES } from '@/catalog/public-routes/writing-embed-session-routes';
import { getRequestLifecycle } from '@/common/http/hooks/request-lifecycle.hook';
import { parseRequestParams } from '@/common/http/parsing/parse-request-params';
import {
  RateLimitGuard,
  SANDBOX_EMBED_RATE_LIMIT,
} from '@/modules/gateway/admission/presentation/rate-limit.guard';
import type { AuthenticatedRequest } from '@/modules/identity/shared/presentation/user-identity/authenticated-request';
import { WritingEmbedChartImage } from '@/modules/writing/grading/application/embed-session/writing-embed-chart-image';
import { WritingEmbedSessions } from '@/modules/writing/grading/application/embed-session/writing-embed-sessions';
import { WritingEmbedSessionGuard } from '@/modules/writing/grading/presentation/writing-embed-session.guard';

const QuestionImageParamsSchema = Type.Object(
  { question_no: Type.String({ pattern: '^[1-9]\\d{0,8}$' }) },
  { additionalProperties: false },
);

@Controller()
@UseGuards(WritingEmbedSessionGuard, RateLimitGuard)
export class WritingEmbedSessionImageController {
  constructor(
    @Inject(WritingEmbedSessions)
    private readonly sessions: WritingEmbedSessions,
    @Inject(WritingEmbedChartImage)
    private readonly images: WritingEmbedChartImage,
  ) {}

  @Get(WRITING_EMBED_SESSION_ROUTES.questionImage.path)
  @SetMetadata(SANDBOX_EMBED_RATE_LIMIT, true)
  async questionImage(
    @Req() request: AuthenticatedRequest,
    @Param() params: unknown,
    @Res() reply: FastifyReply,
  ): Promise<void> {
    const session = request.aihubWritingEmbedSession;
    if (session === undefined) throw this.sessions.unauthorizedSession();
    let questionNo: number;
    try {
      const parsed = parseRequestParams(QuestionImageParamsSchema, params);
      questionNo = Number(parsed.question_no);
    } catch {
      throw this.images.notFound();
    }
    const signal =
      getRequestLifecycle(request.raw)?.signal ??
      AbortSignal.timeout(WRITING_EMBED_SESSION_ROUTES.questionImage.timeoutMs);
    const image = await this.images.getQuestionImage(
      session,
      questionNo,
      signal,
    );
    const bytes = Buffer.from(
      image.bytes.buffer,
      image.bytes.byteOffset,
      image.bytes.byteLength,
    );
    reply
      .status(200)
      .header('Content-Type', image.contentType)
      .header('Cache-Control', 'no-store')
      .header('X-Content-Type-Options', 'nosniff')
      .send(bytes);
  }
}
