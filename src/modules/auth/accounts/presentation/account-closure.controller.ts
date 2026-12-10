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
import type { FastifyReply, FastifyRequest } from 'fastify';

import { PUBLIC_ROUTES } from '@/catalog/public-routes';
import { compatibleRoutePaths } from '@/catalog/route-compatibility';
import { parseRequestBody } from '@/common/http/parsing/parse-request-body';
import { CloseOwnAccountRequestSchema } from '@/contracts/auth/account-closure';
import {
  CLOSE_OWN_ACCOUNT,
  type CloseOwnAccountPort,
} from '@/modules/auth/accounts/application/close-own-account.port';
import { invalidUserAccessToken } from '@/modules/auth/shared/application/local-auth-errors';
import { credentialIp } from '@/modules/auth/shared/presentation/auth-request';
import {
  UserAccessJwtGuard,
  WebSessionClientGuard,
} from '@/modules/auth/web-sessions/public';

const route = PUBLIC_ROUTES['auth.close_account'];

@Controller()
export class AccountClosureController {
  constructor(
    @Inject(CLOSE_OWN_ACCOUNT) private readonly closure: CloseOwnAccountPort,
  ) {}

  @Post(compatibleRoutePaths('auth.close_account'))
  @UseGuards(WebSessionClientGuard, UserAccessJwtGuard)
  @HttpCode(route.successStatus)
  async close(
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
    @Body() body: unknown,
  ): Promise<void> {
    const user = request.aihubUser;
    if (user?.session?.kind !== 'web' || user.proofKeyJkt === undefined) {
      reply.header('WWW-Authenticate', 'DPoP algs="ES256"');
      throw invalidUserAccessToken();
    }
    const input = parseRequestBody(CloseOwnAccountRequestSchema, body, request);
    const outcome = await this.closure.close({
      userId: user.userId,
      sessionId: user.session.id,
      proofKeyJkt: user.proofKeyJkt,
      currentPassword: input.current_password,
      ...(input.mfa_code === undefined ? {} : { mfaCode: input.mfa_code }),
      ip: credentialIp(request),
      requestId: String(request.id),
    });
    if (outcome === 'incomplete') reply.code(202);
  }
}
