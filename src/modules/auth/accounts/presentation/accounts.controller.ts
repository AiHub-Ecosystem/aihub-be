import {
  Body,
  Controller,
  Get,
  HttpCode,
  Inject,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import type { FastifyRequest } from 'fastify';

import { PUBLIC_ROUTES } from '@/catalog/public-routes';
import { compatibleRoutePaths } from '@/catalog/route-compatibility';
import { parseRequestBody } from '@/common/http/parsing/parse-request-body';
import {
  LegalAcceptanceRequestSchema,
  type LegalAcceptanceResponse,
  type ReadCurrentUserResponse,
} from '@/contracts/auth/local-auth';
import {
  LOCAL_SESSION,
  type LocalSessionPort,
} from '@/modules/auth/local-credentials/application/sessions/local-session.port';
import { authenticatedUserId } from '@/modules/auth/shared/presentation/auth-request';
import { UserAccessJwtGuard } from '@/modules/auth/web-sessions/public';

@Controller()
export class AccountsController {
  constructor(
    @Inject(LOCAL_SESSION)
    private readonly sessions: LocalSessionPort,
  ) {}

  @Get(compatibleRoutePaths('me.profile.read'))
  @UseGuards(UserAccessJwtGuard)
  @HttpCode(PUBLIC_ROUTES['me.profile.read'].successStatus)
  async currentUser(
    @Req() request: FastifyRequest,
  ): Promise<ReadCurrentUserResponse> {
    const profile = await this.sessions.currentUser(
      authenticatedUserId(request),
    );
    return {
      data: {
        username: profile.username,
        legal_acceptance: {
          current: {
            terms_of_service: profile.legalAcceptance.current.termsOfService,
            privacy_policy: profile.legalAcceptance.current.privacyPolicy,
          },
          accepted: {
            terms_of_service: profile.legalAcceptance.accepted.termsOfService,
            privacy_policy: profile.legalAcceptance.accepted.privacyPolicy,
          },
          requires_acceptance: profile.legalAcceptance.requiresAcceptance,
        },
      },
      meta: { request_id: String(request.id) },
    };
  }

  @Post(compatibleRoutePaths('me.legal-acceptances.create'))
  @UseGuards(UserAccessJwtGuard)
  @HttpCode(PUBLIC_ROUTES['me.legal-acceptances.create'].successStatus)
  async acceptLegal(
    @Req() request: FastifyRequest,
    @Body() body: unknown,
  ): Promise<LegalAcceptanceResponse> {
    const input = parseRequestBody(LegalAcceptanceRequestSchema, body, request);
    const legalAcceptance = await this.sessions.acceptLegal(
      authenticatedUserId(request),
      {
        ...(input.terms_of_service_version === undefined
          ? {}
          : { termsOfServiceVersion: input.terms_of_service_version }),
        ...(input.privacy_policy_version === undefined
          ? {}
          : { privacyPolicyVersion: input.privacy_policy_version }),
      },
    );
    return {
      data: {
        legal_acceptance: {
          current: {
            terms_of_service:
              legalAcceptance.legalAcceptance.current.termsOfService,
            privacy_policy:
              legalAcceptance.legalAcceptance.current.privacyPolicy,
          },
          accepted: {
            terms_of_service:
              legalAcceptance.legalAcceptance.accepted.termsOfService,
            privacy_policy:
              legalAcceptance.legalAcceptance.accepted.privacyPolicy,
          },
          requires_acceptance:
            legalAcceptance.legalAcceptance.requiresAcceptance,
        },
      },
      meta: { request_id: String(request.id) },
    };
  }
}
