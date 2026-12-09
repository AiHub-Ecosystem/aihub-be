import {
  type CanActivate,
  type ExecutionContext,
  Inject,
  Injectable,
} from '@nestjs/common';

import {
  API_KEY_AUTHENTICATOR,
  type ApiKeyAuthenticatorPort,
} from '@/modules/identity/api-keys/application/authentication/api-key-authenticator.port';
import {
  PRACTICE_CONTENT_TRIAL_OPERATION,
  authenticateApiKey,
  forbidden,
} from '@/modules/identity/api-keys/presentation/authenticate-api-key';
import type { AuthenticatedRequest } from '@/modules/identity/shared/presentation/user-identity/authenticated-request';
import type { RequestEnvironmentConfig } from '@/modules/identity/shared/presentation/user-identity/request-environment';
import { RUNTIME_PRESENTATION_CONFIGURATION } from '@/modules/secrets/application/runtime-connection-configuration.port';

export const PRACTICE_CONTENT_API_KEY_SCOPES = [
  'practice.read',
  'writing.grade',
  'speaking.grade',
  'writing.exercise',
] as const;

@Injectable()
export class PracticeContentApiKeyGuard implements CanActivate {
  constructor(
    @Inject(API_KEY_AUTHENTICATOR)
    private readonly authenticator: ApiKeyAuthenticatorPort,
    @Inject(RUNTIME_PRESENTATION_CONFIGURATION)
    private readonly configuration: RequestEnvironmentConfig,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<AuthenticatedRequest>();
    const authenticated = await authenticateApiKey(
      request,
      this.authenticator,
      this.configuration,
      {
        forceFresh: false,
        trialOperation: PRACTICE_CONTENT_TRIAL_OPERATION,
      },
    );
    if (
      !PRACTICE_CONTENT_API_KEY_SCOPES.some((scope) =>
        authenticated.scopes.includes(scope),
      )
    ) {
      throw forbidden();
    }
    return true;
  }
}
