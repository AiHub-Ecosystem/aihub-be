import {
  type CanActivate,
  type ExecutionContext,
  Inject,
  Injectable,
} from '@nestjs/common';
import type { FastifyRequest } from 'fastify';

import { authenticatedUserContextMissing } from '@/common/errors/auth-boundary-errors';
import { enforceAuthRateLimitsWithRejectionMetric } from '@/modules/auth/public/auth-rate-limit';
import {
  AUTH_RATE_LIMITER,
  type AuthRateLimiterPort,
} from '@/modules/auth/rate-limit/application/auth-rate-limiter.port';

const IDENTITY_CONFIG_SAVE_RATE_LIMIT = {
  scope: 'identity_config_user',
  limit: 10,
  windowMs: 15 * 60_000,
} as const;

/** Runs after JWT authentication and before pipes reject malformed saves (ADR-0207). */
@Injectable()
export class IdentityConfigSaveGuard implements CanActivate {
  constructor(
    @Inject(AUTH_RATE_LIMITER)
    private readonly rateLimiter: AuthRateLimiterPort,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<FastifyRequest>();
    const userId = request.aihubUser?.userId;
    if (userId === undefined) throw authenticatedUserContextMissing();

    await enforceAuthRateLimitsWithRejectionMetric(this.rateLimiter, [
      { ...IDENTITY_CONFIG_SAVE_RATE_LIMIT, key: userId },
    ]);
    return true;
  }
}
