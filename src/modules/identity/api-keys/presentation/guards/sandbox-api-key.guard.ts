import { AIHUB_ENVIRONMENT } from '@/common/request-context/aihub-environment';
import {
  type CanActivate,
  type ExecutionContext,
  Inject,
  Injectable,
} from '@nestjs/common';

import { AppError } from '@/common/errors/app-error';
import {
  API_KEY_AUTHENTICATOR,
  type ApiKeyAuthenticatorPort,
} from '@/modules/identity/api-keys/application/authentication/api-key-authenticator.port';
import {
  authenticateApiKey,
  forbidden,
} from '@/modules/identity/api-keys/presentation/authenticate-api-key';
import { REQUEST_ENVIRONMENT_CONFIG } from '@/modules/identity/shared/application/request-environment-config.port';
import type { AuthenticatedRequest } from '@/modules/identity/shared/presentation/user-identity/authenticated-request';
import {
  type RequestEnvironmentConfig,
  resolveAihubEnvironment,
} from '@/modules/identity/shared/presentation/user-identity/request-environment';
import {
  SANDBOX_ASSERTION_POLICY,
  type SandboxAssertionPolicyPort,
} from '@/modules/identity/user-assertions/application/sandbox/sandbox-assertion-policy.port';

function notFound(): AppError {
  return new AppError({
    code: 'NOT_FOUND',
    message: 'Resource was not found',
    retryable: false,
  });
}

/**
 * Authenticates a sandbox mint request.
 *
 * `ApiKeyGuard` cannot serve here: it resolves an operation id against
 * `OPERATION_CATALOG`, and every dispatch entry must name a downstream service,
 * a downstream path, and request and response contracts. Minting has no
 * downstream. Adding a synthetic entry to satisfy the guard would also place a
 * phantom proxy operation in the generated OpenAPI document and Postman
 * collection. Minting is declared instead in `PUBLIC_ROUTES`, which describes
 * it without giving it a dispatcher. The authentication step itself is shared
 * rather than copied, so both guards admit exactly the same keys.
 *
 * Authorization is membership of the configured sandbox allowlist rather than
 * a scope. A scope would have to be granted somewhere, and a scope granted by
 * mistake to a real tenant's key would let that tenant mint. Deployment
 * configuration is the narrower control.
 *
 * There is deliberately no development bypass here. `ApiKeyGuard` has one for
 * unauthenticated local work; minting produces a credential, and a route that
 * hands one out without a key is not something to leave switchable.
 */
@Injectable()
export class SandboxApiKeyGuard implements CanActivate {
  constructor(
    @Inject(API_KEY_AUTHENTICATOR)
    private readonly authenticator: ApiKeyAuthenticatorPort,
    @Inject(SANDBOX_ASSERTION_POLICY)
    private readonly policy: SandboxAssertionPolicyPort,
    @Inject(REQUEST_ENVIRONMENT_CONFIG)
    private readonly configuration: Pick<
      RequestEnvironmentConfig,
      | 'AIHUB_RUNTIME_DATABASE_SCOPE'
      | 'NODE_ENV'
      | 'AIHUB_ALLOW_UNAUTHENTICATED_DEV'
      | 'AIHUB_PRODUCTION_HOST'
      | 'AIHUB_STAGING_HOST'
      | 'AIHUB_DEVELOPMENT_HOST'
      | 'AIHUB_SANDBOX_HOST'
    >,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<AuthenticatedRequest>();

    // No sandbox configured means this route does not exist for this
    // deployment. Answering 404 keeps its absence indistinguishable from a
    // build that never had the route.
    if (
      this.configuration.AIHUB_RUNTIME_DATABASE_SCOPE !== 'sandbox' ||
      !this.policy.isEnabled()
    ) {
      throw notFound();
    }

    const environment = resolveAihubEnvironment(request, this.configuration);
    if (environment !== AIHUB_ENVIRONMENT.sandbox) {
      throw notFound();
    }

    const authenticated = await authenticateApiKey(
      request,
      this.authenticator,
      this.configuration,
    );

    if (!this.policy.allows(authenticated.organizationId)) {
      throw forbidden();
    }

    request.aihubAuth = authenticated;

    return true;
  }
}
