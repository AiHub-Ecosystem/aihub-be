import {
  Body,
  Controller,
  HttpCode,
  Inject,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import type { FastifyRequest } from 'fastify';

import { PUBLIC_ROUTES } from '@/catalog/public-routes';
import { compatibleRoutePaths } from '@/catalog/route-compatibility';
import { AppError } from '@/common/errors/app-error';
import { invalidRequest } from '@/common/errors/invalid-request';
import { parseRequestBody } from '@/common/http/parsing/parse-request-body';
import {
  SandboxTrialRequestSchema,
  type SandboxTrialResponse,
} from '@/contracts/sandbox/demo-trial-key';
import { authCallerGroup } from '@/modules/auth/public/caller-group';
import { forwardedVisitorIp } from '@/modules/identity/api-keys/public/api-key-guards';
import {
  IssueSandboxTrial,
  SANDBOX_TRIAL_ISSUER,
  sandboxTrialRefused,
} from '@/modules/identity/sandbox-trial/application/issue-sandbox-trial';
import {
  type RequestEnvironmentConfig,
  resolveAihubEnvironment,
} from '@/modules/identity/shared/presentation/user-identity/request-environment';
import { RUNTIME_PRESENTATION_CONFIGURATION } from '@/modules/secrets/application/runtime-connection-configuration.port';
import { SandboxTrialClientGuard } from './sandbox-trial-client.guard';
import { recordSandboxTrialIssuance } from './sandbox-trial-issuance-metric';

@Controller()
@UseGuards(SandboxTrialClientGuard)
export class SandboxTrialController {
  constructor(
    @Inject(SANDBOX_TRIAL_ISSUER)
    private readonly issuer: IssueSandboxTrial,
    @Inject(RUNTIME_PRESENTATION_CONFIGURATION)
    private readonly configuration: RequestEnvironmentConfig,
  ) {}

  @Post(compatibleRoutePaths('sandbox.demo-key.trial'))
  @HttpCode(PUBLIC_ROUTES['sandbox.demo-key.trial'].successStatus)
  async issue(
    @Req() request: FastifyRequest,
    @Body() body: unknown,
  ): Promise<{ data: SandboxTrialResponse; meta: { request_id: string } }> {
    if (resolveAihubEnvironment(request, this.configuration) !== 'production') {
      throw new AppError({
        code: 'ENVIRONMENT_NOT_ALLOWED',
        message: 'Sandbox trial keys are issued from the Production API',
        retryable: false,
      });
    }

    parseRequestBody(SandboxTrialRequestSchema, body, request);
    const visitorIp = forwardedVisitorIp(request);
    if (visitorIp === undefined) {
      recordSandboxTrialIssuance('visitor_ip_missing');
      throw invalidRequest();
    }

    const outcome = await this.issuer
      .issue(authCallerGroup(visitorIp))
      .catch((error: unknown) => {
        recordSandboxTrialIssuance('store_unavailable');
        throw error;
      });
    recordSandboxTrialIssuance(outcome.kind);
    if (outcome.kind !== 'issued') throw sandboxTrialRefused(outcome.kind);

    return {
      data: {
        api_key: outcome.grant.key.raw,
        user_id: outcome.grant.userId,
        expires_at: outcome.grant.expiresAt.toISOString(),
      },
      meta: { request_id: request.id },
    };
  }
}
