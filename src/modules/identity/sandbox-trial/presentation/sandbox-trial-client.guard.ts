import { createHmac } from 'node:crypto';

import { clientSecretMissingOrInvalid } from '@/common/errors/auth-boundary-errors';
import { constantTimeEquals } from '@/common/security/constant-time-equals';
import { clientSecretFrom } from '@/modules/auth/public/client-secret-header';
import {
  WEB_SESSION_CLIENT_SECRET,
  type WebSessionClientSecretPort,
} from '@/modules/auth/web-sessions/application/web-session-client-secret.port';
import {
  type CanActivate,
  type ExecutionContext,
  Inject,
  Injectable,
} from '@nestjs/common';
import type { FastifyRequest } from 'fastify';
import { recordSandboxTrialIssuance } from './sandbox-trial-issuance-metric';

@Injectable()
export class SandboxTrialClientGuard implements CanActivate {
  constructor(
    @Inject(WEB_SESSION_CLIENT_SECRET)
    private readonly secret: WebSessionClientSecretPort,
  ) {}

  canActivate(context: ExecutionContext): boolean {
    const request = context.switchToHttp().getRequest<FastifyRequest>();
    const presented = clientSecretFrom(request);
    const root = this.secret.resolve();
    // Keep the issuance credential distinct from the Web Session credential.
    const expected =
      root !== undefined && root !== ''
        ? createHmac('sha256', root)
            .update('aihub-sandbox-trial-issuance:v1')
            .digest('base64url')
        : undefined;
    if (
      expected === undefined ||
      presented === undefined ||
      !constantTimeEquals(presented, expected)
    ) {
      recordSandboxTrialIssuance('invalid_client');
      throw clientSecretMissingOrInvalid();
    }
    request.aihubClientIpSource = 'customer_web_bff';
    return true;
  }
}
