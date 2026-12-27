import {
  AIHUB_ENVIRONMENT,
  type AihubEnvironment,
} from '@/common/request-context/aihub-environment';
import {
  type CanActivate,
  type ExecutionContext,
  HttpException,
  Inject,
  Injectable,
  Optional,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';

import { OPERATION_CATALOG } from '@/catalog/operations/operation-catalog';
import type { OperationId } from '@/catalog/operations/operation-id';
import { AppError } from '@/common/errors/app-error';
import {
  authenticationConfigurationInvalid,
  clientSecretMissingOrInvalid,
} from '@/common/errors/auth-boundary-errors';
import type { ClientIpSource } from '@/common/http/client-ip-source';
import { recordRejected } from '@/common/observability/metrics/rejected-metric';
import { constantTimeEquals } from '@/common/security/constant-time-equals';
import { clientSecretFrom } from '@/modules/auth/public/client-secret-header';
import {
  WEB_SESSION_CLIENT_SECRET,
  type WebSessionClientSecretPort,
} from '@/modules/auth/web-sessions/application/web-session-client-secret.port';
import {
  API_KEY_AUTHENTICATOR,
  type ApiKeyAuthenticatorPort,
  type AuthenticatedApiKey,
} from '@/modules/identity/api-keys/application/authentication/api-key-authenticator.port';
import { hashApiKey } from '@/modules/identity/api-keys/application/organization-api-key-generator';
import { isAiServiceScope } from '@/modules/identity/api-keys/domain/api-key';
import {
  authenticateApiKey,
  forbidden,
  forwardedVisitorIp,
} from '@/modules/identity/api-keys/presentation/authenticate-api-key';
import { REQUEST_ENVIRONMENT_CONFIG } from '@/modules/identity/shared/application/request-environment-config.port';
import {
  ADDITIONAL_OPERATION_SCOPES_METADATA,
  REQUIRED_OPERATION_METADATA,
} from '@/modules/identity/shared/presentation/access-control/require-operation.decorator';
import type { AuthenticatedRequest } from '@/modules/identity/shared/presentation/user-identity/authenticated-request';
import {
  LOCAL_DEVELOPMENT_ORGANIZATION_ID,
  type RequestEnvironmentConfig,
  isLocalAuthBypassEnabled,
  resolveAihubEnvironment,
} from '@/modules/identity/shared/presentation/user-identity/request-environment';
import { openMeteringEvidence } from '@/modules/metering/public/metering-evidence';

function visitorIpForBffRequest(
  request: AuthenticatedRequest,
  secret: WebSessionClientSecretPort | undefined,
): string | undefined {
  const presented = clientSecretFrom(request);
  if (presented === undefined) return undefined;

  const expected = secret?.resolve();
  if (expected === undefined || expected.length === 0) {
    throw authenticationConfigurationInvalid({
      diagnostic: 'bff-client-secret-not-configured',
    });
  }
  if (!constantTimeEquals(presented, expected)) {
    recordRejected('auth');
    throw clientSecretMissingOrInvalid();
  }

  request.aihubClientIpSource = 'customer_web_bff' satisfies ClientIpSource;
  const visitorIp = forwardedVisitorIp(request);
  if (visitorIp === undefined) {
    throw authenticationConfigurationInvalid({
      diagnostic: 'bff-visitor-ip-missing-or-invalid',
    });
  }
  return visitorIp;
}

function localDevelopmentIdentity(
  operation: (typeof OPERATION_CATALOG)[OperationId],
  environment: AihubEnvironment,
): AuthenticatedApiKey {
  return {
    organizationId: LOCAL_DEVELOPMENT_ORGANIZATION_ID,
    apiKeyId: 'local-development',
    environment,
    scopes: [operation.requiredScope],
    rateLimitRpm: 600,
    maxConcurrent: 20,
    monthlyRequestQuota: null,
    hardStopOnQuota: false,
    allowedEnvironments: [environment],
  };
}

@Injectable()
export class ApiKeyGuard implements CanActivate {
  constructor(
    @Inject(Reflector)
    private readonly reflector: Reflector,
    @Inject(API_KEY_AUTHENTICATOR)
    private readonly authenticator: ApiKeyAuthenticatorPort,
    @Optional()
    @Inject(REQUEST_ENVIRONMENT_CONFIG)
    private readonly configuration?: RequestEnvironmentConfig,
    @Optional()
    @Inject(WEB_SESSION_CLIENT_SECRET)
    private readonly webSessionClientSecret?: WebSessionClientSecretPort,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<AuthenticatedRequest>();
    let stage = 'operation_metadata';

    try {
      const operationId = this.reflector.getAllAndOverride<OperationId>(
        REQUIRED_OPERATION_METADATA,
        [context.getHandler(), context.getClass()],
      );

      if (!(operationId in OPERATION_CATALOG)) {
        throw authenticationConfigurationInvalid();
      }

      const operation = OPERATION_CATALOG[operationId];
      const configuredScopes = this.reflector.getAllAndOverride<
        readonly string[]
      >(ADDITIONAL_OPERATION_SCOPES_METADATA, [
        context.getHandler(),
        context.getClass(),
      ]) as readonly string[] | undefined;
      const additionalScopes = configuredScopes ?? [];
      stage = 'runtime_configuration';
      const configuration = this.requireConfiguration();
      stage = 'environment_resolution';
      const environment = resolveAihubEnvironment(request, configuration);
      stage = 'bff_authentication';
      const bffVisitorIp = visitorIpForBffRequest(
        request,
        this.webSessionClientSecret,
      );
      const header = request.headers['x-api-key'];

      if (
        environment === AIHUB_ENVIRONMENT.development &&
        header === undefined &&
        isLocalAuthBypassEnabled(configuration)
      ) {
        const authenticated = localDevelopmentIdentity(operation, environment);
        request.aihubAuth = authenticated;
        stage = 'metering_evidence';
        openMeteringEvidence(request, {
          operation: operationId,
          organizationId: authenticated.organizationId,
          apiKeyId: authenticated.apiKeyId,
          environment: authenticated.environment,
        });
        return true;
      }

      stage = 'api_key_authentication';
      const authenticated = await authenticateApiKey(
        request,
        this.authenticator,
        configuration,
        {
          ...(bffVisitorIp === undefined ? {} : { clientIp: bffVisitorIp }),
          trialOperation: operationId,
          ...(isAiServiceScope(operation.requiredScope) ||
          additionalScopes.some(isAiServiceScope)
            ? { forceFresh: true }
            : {}),
        },
      );
      request.aihubAuth = authenticated;
      if (typeof header === 'string')
        request.aihubApiKeyHash = hashApiKey(header);
      stage = 'metering_evidence';
      openMeteringEvidence(request, {
        operation: operationId,
        organizationId: authenticated.organizationId,
        apiKeyId: authenticated.apiKeyId,
        environment: authenticated.environment,
      });

      stage = 'scope_authorization';
      if (
        ![operation.requiredScope, ...additionalScopes].some((scope) =>
          authenticated.scopes.includes(scope),
        )
      ) {
        throw forbidden();
      }

      return true;
    } catch (error) {
      const isServerError =
        error instanceof AppError
          ? error.httpStatus >= 500
          : error instanceof HttpException
            ? error.getStatus() >= 500
            : true;
      if (isServerError) {
        const correlationId = request.headers['x-correlation-id'];
        request.log.error({
          event: 'api_key_guard_internal_error',
          request_id: String(request.id),
          ...(typeof correlationId === 'string' &&
          /^req_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
            correlationId,
          )
            ? { correlation_id: correlationId }
            : {}),
          stage,
          error_type: error instanceof Error ? error.name : typeof error,
          ...(error instanceof AppError && error.diagnostic !== undefined
            ? { error_diagnostic: error.diagnostic }
            : {}),
        });
      }
      throw error;
    }
  }

  private requireConfiguration(): RequestEnvironmentConfig {
    if (this.configuration === undefined) {
      throw authenticationConfigurationInvalid();
    }
    return this.configuration;
  }
}
