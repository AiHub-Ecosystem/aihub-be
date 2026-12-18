import {
  type CanActivate,
  type ExecutionContext,
  Inject,
  Injectable,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { FastifyReply } from 'fastify';

import { allowsGeneratedUserIdentity } from '@/catalog/operations/generated-user-identity';
import { compatibleRoutePaths } from '@/catalog/route-compatibility';
import { endUserErasureInProgress } from '@/common/errors/end-user-erasure-in-progress';
import { databaseUnavailableError } from '@/common/postgres/postgres-unavailable-error';
import {
  API_KEY_AUTHENTICATOR,
  type ApiKeyAuthenticatorPort,
} from '@/modules/identity/api-keys/application/authentication/api-key-authenticator.port';
import { isAiServiceScope } from '@/modules/identity/api-keys/domain/api-key';
import {
  USER_IDENTITY_RESOLVER,
  type UserIdentityResolverPort,
} from '@/modules/identity/user-assertions/application/user-identity-resolver.port';
import {
  END_USER_ERASURE_FENCE,
  type EndUserErasureFencePort,
} from '@/modules/privacy/public/end-user-erasure-fence';
import { RUNTIME_PRESENTATION_CONFIGURATION } from '@/modules/secrets/application/runtime-connection-configuration.port';

import {
  authenticateApiKey,
  forbidden,
} from '@/modules/identity/api-keys/presentation/authenticate-api-key';
import { REQUIRED_API_KEY_SCOPE_METADATA } from '@/modules/identity/shared/presentation/access-control/require-api-key-scope.decorator';
import type { AuthenticatedRequest } from '@/modules/identity/shared/presentation/user-identity/authenticated-request';
import type { RequestEnvironmentConfig } from '@/modules/identity/shared/presentation/user-identity/request-environment';
import { resolveRequestUserIdentity } from '@/modules/identity/shared/presentation/user-identity/resolve-user-identity';

/** Authenticates an API-key Public API Route that also resolves an End-User ID. */
@Injectable()
export class ApiKeyUserIdentityGuard implements CanActivate {
  constructor(
    @Inject(Reflector)
    private readonly reflector: Reflector,
    @Inject(API_KEY_AUTHENTICATOR)
    private readonly authenticator: ApiKeyAuthenticatorPort,
    @Inject(USER_IDENTITY_RESOLVER)
    private readonly resolver: UserIdentityResolverPort,
    @Inject(RUNTIME_PRESENTATION_CONFIGURATION)
    private readonly configuration: RequestEnvironmentConfig,
    @Inject(END_USER_ERASURE_FENCE)
    private readonly fence: EndUserErasureFencePort,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<AuthenticatedRequest>();
    const requiredScope = this.reflector.getAllAndOverride<string>(
      REQUIRED_API_KEY_SCOPE_METADATA,
      [context.getHandler(), context.getClass()],
    ) as string | undefined;
    const authenticated = await authenticateApiKey(
      request,
      this.authenticator,
      this.configuration,
      requiredScope !== undefined && isAiServiceScope(requiredScope)
        ? { forceFresh: true }
        : {},
    );
    if (
      requiredScope !== undefined &&
      !authenticated.scopes.includes(requiredScope)
    ) {
      throw forbidden();
    }
    const audioCreate = 'speaking.audioUploads.create';
    const routeOptions = request.routeOptions as
      | { readonly url?: string | undefined }
      | undefined;
    const starts =
      compatibleRoutePaths(audioCreate).includes(routeOptions?.url ?? '') &&
      allowsGeneratedUserIdentity(audioCreate);
    request.aihubIdentity = await resolveRequestUserIdentity(
      request,
      () => context.switchToHttp().getResponse<FastifyReply>(),
      this.resolver,
      starts ? 'upload' : undefined,
    );
    let fenced: boolean;
    try {
      fenced = await this.fence.isFenced({
        organizationId: request.aihubIdentity.organizationId,
        endUserId: request.aihubIdentity.userId,
      });
    } catch (error) {
      throw databaseUnavailableError(
        error,
        'End-user erasure fence unavailable',
      );
    }
    if (fenced) throw endUserErasureInProgress();
    return true;
  }
}
