import {
  type CanActivate,
  type ExecutionContext,
  Inject,
  Injectable,
} from '@nestjs/common';
import type { FastifyRequest } from 'fastify';

import { AppError } from '@/common/errors/app-error';
import { authenticatedUserContextMissing } from '@/common/errors/auth-boundary-errors';
import { recordRejected } from '@/common/observability/metrics/rejected-metric';
import { enforceAuthRateLimits } from '@/modules/auth/public/auth-rate-limit';
import {
  AUTH_RATE_LIMITER,
  type AuthRateLimiterPort,
} from '@/modules/auth/rate-limit/application/auth-rate-limiter.port';

const IDENTITY_CONFIG_SAVE_LIMIT = 10;
const IDENTITY_CONFIG_SAVE_WINDOW_MS = 15 * 60_000;

/** Runs after JWT authentication and before pipes reject malformed saves (ADR-0206). */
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

    try {
      await enforceAuthRateLimits(this.rateLimiter, [
        {
          scope: 'identity_config_user',
          key: userId,
          limit: IDENTITY_CONFIG_SAVE_LIMIT,
          windowMs: IDENTITY_CONFIG_SAVE_WINDOW_MS,
        },
      ]);
    } catch (error) {
      if (error instanceof AppError && error.code === 'RATE_LIMITED') {
        recordRejected('rate_limit');
      }
      throw error;
    }
    return true;
  }
}
