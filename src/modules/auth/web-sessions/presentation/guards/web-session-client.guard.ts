import { internalError } from '@/common/errors/app-error';
import { clientSecretMissingOrInvalid } from '@/common/errors/auth-boundary-errors';
import { constantTimeEquals } from '@/common/security/constant-time-equals';
import {
  AUTH_RATE_LIMITER,
  type AuthRateLimiterPort,
} from '@/modules/auth/rate-limit/application/auth-rate-limiter.port';
import {
  authCallerGroup,
  enforceAuthRateLimitsWithRejectionMetric,
} from '@/modules/auth/rate-limit/public/auth-rate-limit';
import {
  WEB_SESSION_CLIENT_SECRET,
  type WebSessionClientSecretPort,
} from '@/modules/auth/web-sessions/application/web-session-client-secret.port';
import { webSessionUnavailable } from '@/modules/auth/web-sessions/application/web-session-errors';
import {
  WEB_SESSION_CLIENT_SECRET_HEADER,
  clientSecretFrom,
} from '@/modules/auth/web-sessions/public/client-secret-header';
import {
  type CanActivate,
  type ExecutionContext,
  Inject,
  Injectable,
} from '@nestjs/common';
import type { FastifyRequest } from 'fastify';
import { recordWebSessionClientSecretFailure } from './web-session-client-secret-metric';

/** ADR-0282 decision 1: the failed client-secret budget, 20 per caller group. */
const CLIENT_SECRET_RATE_LIMIT = {
  scope: 'web_session_client_secret_ip',
  limit: 20,
  windowMs: 5 * 60 * 1000,
} as const;

async function authenticateClient(
  context: ExecutionContext,
  secret: WebSessionClientSecretPort,
  limiter: AuthRateLimiterPort,
  countsMissing: boolean,
): Promise<boolean> {
  const http = context.switchToHttp();
  const request = http.getRequest<FastifyRequest>();
  const supplied =
    request.headers[WEB_SESSION_CLIENT_SECRET_HEADER.toLowerCase()] !==
    undefined;
  if (!supplied && !countsMissing) return true;

  const expected = secret.resolve();
  if (expected === undefined || expected.length === 0) {
    throw webSessionUnavailable(
      internalError('no Customer Web BFF client secret is provisioned'),
    );
  }
  const presented = clientSecretFrom(request);
  if (presented !== undefined && constantTimeEquals(presented, expected)) {
    request.aihubClientIpSource = 'customer_web_bff';
    return true;
  }

  // The budget is checked and spent before the refusal: a correct secret
  // still succeeds after exhaustion, and only failed guesses are counted.
  recordWebSessionClientSecretFailure();
  await enforceAuthRateLimitsWithRejectionMetric(limiter, [
    {
      ...CLIENT_SECRET_RATE_LIMIT,
      key: authCallerGroup(request.ip || 'unknown'),
    },
  ]);
  throw clientSecretMissingOrInvalid();
}

/** Authenticates the BFF before controller validation or application lookups. */
@Injectable()
export class WebSessionClientGuard implements CanActivate {
  constructor(
    @Inject(WEB_SESSION_CLIENT_SECRET)
    private readonly secret: WebSessionClientSecretPort,
    @Inject(AUTH_RATE_LIMITER)
    private readonly rateLimiter: AuthRateLimiterPort,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    return authenticateClient(context, this.secret, this.rateLimiter, true);
  }
}

@Injectable()
export class OptionalWebSessionClientGuard implements CanActivate {
  constructor(
    @Inject(WEB_SESSION_CLIENT_SECRET)
    private readonly secret: WebSessionClientSecretPort,
    @Inject(AUTH_RATE_LIMITER)
    private readonly rateLimiter: AuthRateLimiterPort,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    return authenticateClient(context, this.secret, this.rateLimiter, false);
  }
}
