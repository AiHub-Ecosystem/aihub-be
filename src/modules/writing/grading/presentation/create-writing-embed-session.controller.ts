import { PUBLIC_ROUTES } from '@/catalog/public-routes';
import { compatibleRoutePaths } from '@/catalog/route-compatibility';
import { AppError } from '@/common/errors/app-error';
import { parseRequestBody } from '@/common/http/parsing/parse-request-body';
import {
  CreateWritingEmbedSessionRequestSchema,
  type WritingEmbedSessionResponseEnvelope,
} from '@/contracts/writing/v2/writing-embed-session';
import { RateLimitGuard } from '@/modules/gateway/admission/presentation/rate-limit.guard';
import { ApiKeyGuard } from '@/modules/identity/api-keys/presentation/guards/api-key.guard';
import { RequireOperation } from '@/modules/identity/shared/presentation/access-control/require-operation.decorator';
import type { AuthenticatedRequest } from '@/modules/identity/shared/presentation/user-identity/authenticated-request';
import { UserIdentityGuard } from '@/modules/identity/shared/presentation/user-identity/user-identity.guard';
import { WritingEmbedSessions } from '@/modules/writing/grading/application/embed-session/writing-embed-sessions';
import { ownerOf } from '@/modules/writing/grading/presentation/writing-practice-owner';
import {
  Body,
  Controller,
  HttpCode,
  Inject,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';

@Controller()
@UseGuards(ApiKeyGuard, UserIdentityGuard)
export class CreateWritingEmbedSessionController {
  constructor(
    @Inject(WritingEmbedSessions)
    private readonly sessions: WritingEmbedSessions,
  ) {}

  @Post(compatibleRoutePaths('writing.embedSessions.create'))
  @RequireOperation('writing.v2.practice-sessions.micro-exercises.create')
  @UseGuards(RateLimitGuard)
  @HttpCode(PUBLIC_ROUTES['writing.embedSessions.create'].successStatus)
  async create(
    @Req() request: AuthenticatedRequest,
    @Body() body: unknown,
  ): Promise<WritingEmbedSessionResponseEnvelope> {
    const parsed = parseRequestBody(
      CreateWritingEmbedSessionRequestSchema,
      body,
      request,
    );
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
}
