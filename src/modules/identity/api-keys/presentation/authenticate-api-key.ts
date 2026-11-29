import { isIP } from 'node:net';

import type { OperationId } from '@/catalog/operation-id';
import { AppError } from '@/common/errors/app-error';
import { userIdentityRequired } from '@/common/errors/user-identity-required';
import { recordRejected } from '@/common/observability/metrics/rejected-metric';
import type {
  ApiKeyAuthenticatorPort,
  AuthenticatedApiKey,
} from '@/modules/identity/api-keys/application/api-key-authenticator.port';
import {
  sandboxTrialApprovedForMonth,
  sandboxTrialDenied,
} from '@/modules/identity/sandbox-trial/application/sandbox-trial-policy';
import type { AuthenticatedRequest } from '@/modules/identity/shared/presentation/authenticated-request';
import {
  type RequestEnvironmentConfig,
  resolveAihubEnvironment,
} from '@/modules/identity/shared/presentation/request-environment';
import { invalidUserIdentity } from '@/modules/identity/user-assertions/application/user-identity-errors';

export function forbidden(): AppError {
  recordRejected('auth');
  return new AppError({
    code: 'FORBIDDEN',
    message: 'API key is not authorized for this operation',
    retryable: false,
  });
}

/**
 * The visitor address a Customer Web BFF forwards, or `undefined` when the
 * header is absent or is not an IP address. Trust it only after the BFF's
 * client secret has been verified.
 */
export function forwardedVisitorIp(
  request: AuthenticatedRequest,
): string | undefined {
  const visitorIp = request.headers['x-aihub-visitor-ip'];
  return typeof visitorIp === 'string' && isIP(visitorIp) !== 0
    ? visitorIp
    : undefined;
}

export interface AuthenticateApiKeyOptions {
  /** Use when the route must observe revocation and policy changes immediately. */
  readonly forceFresh?: boolean;
  /** Only explicitly authorized operations accept trial credentials. */
  readonly trialOperation?: OperationId;
  /** Trusted only after a server-to-server BFF guard has authenticated the caller. */
  readonly clientIp?: string;
}

/**
 * Turns the `X-API-Key` header into an authenticated identity and attaches it
 * to the request.
 *
 * Shared by every guard that authenticates a key, so that the environment
 * binding, the missing-header case, and the client address the brute-force
 * counter keys on are decided in one place. A second guard that reimplemented
 * this would be free to drift into authenticating slightly differently, which
 * is the kind of difference nobody notices until it matters.
 */
export async function authenticateApiKey(
  request: AuthenticatedRequest,
  authenticator: ApiKeyAuthenticatorPort,
  configuration: RequestEnvironmentConfig,
  options: AuthenticateApiKeyOptions = {},
): Promise<AuthenticatedApiKey> {
  const environment = resolveAihubEnvironment(request, configuration);
  const rawHeader = request.headers['x-api-key'];
  const value = typeof rawHeader === 'string' ? rawHeader : '';
  const authenticated = await authenticator.authenticate({
    value,
    environment,
    clientIp: options.clientIp ?? (request.ip || 'unknown'),
    ...(options.forceFresh === true ? { forceFresh: true } : {}),
  });

  authorizeSandboxTrial(
    request,
    authenticated,
    configuration,
    options.trialOperation,
  );
  request.aihubAuth = authenticated;
  return authenticated;
}

function authorizeSandboxTrial(
  request: AuthenticatedRequest,
  authorization: AuthenticatedApiKey,
  configuration: RequestEnvironmentConfig,
  operation: OperationId | undefined,
): void {
  const trialOrganization = configuration.AIHUB_SANDBOX_TRIAL_ORGANIZATION_ID;
  if (authorization.trialUserId === undefined) {
    if (authorization.organizationId === trialOrganization) throw forbidden();
    return;
  }
  if (
    authorization.environment !== 'sandbox' ||
    operation !== 'writing.v2.task2.grade'
  ) {
    throw forbidden();
  }
  if (
    authorization.organizationId !== trialOrganization ||
    !sandboxTrialApprovedForMonth(
      configuration.AIHUB_SANDBOX_TRIAL_APPROVED_MONTH,
      new Date(),
    )
  ) {
    throw sandboxTrialDenied();
  }
  const identity = request.headers['x-user-identity'];
  if (identity === undefined) {
    recordRejected('auth');
    throw userIdentityRequired();
  }
  if (identity !== authorization.trialUserId) {
    recordRejected('auth');
    throw invalidUserIdentity();
  }
}
