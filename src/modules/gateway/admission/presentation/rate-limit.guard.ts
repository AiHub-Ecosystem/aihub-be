import {
  type CanActivate,
  type ExecutionContext,
  Inject,
  Injectable,
} from '@nestjs/common';
import type { FastifyReply } from 'fastify';

import { recordRejected } from '@/common/observability/metrics/rejected-metric';
import { getAuthenticatedApiKey } from '@/common/security/authenticated-request';
import { rateLimitedError } from '@/modules/gateway/admission/application/rate-limited-error';
import {
  RATE_LIMITER,
  type RateLimiterPort,
} from '@/modules/gateway/admission/application/rate-limiter.port';
import type { AuthenticatedRequest } from '@/modules/gateway/shared/presentation/authenticated-request';
import { reportStanding } from './rate-limit-standing';

/**
 * The Organization rate limit for routes outside the graded-request chain
 * (uploads, Sandbox). Graded requests are admitted by `GradedPipelineEngine`,
 * which applies the same allowance with the retry budget and quota.
 *
 * Lives in `gateway` rather than any one operation's module: rate limiting
 * applies across an Organization's API keys. Sandbox also carries its
 * separately-owned per-key cap.
 */
@Injectable()
export class RateLimitGuard implements CanActivate {
  constructor(
    @Inject(RATE_LIMITER)
    private readonly limiter: RateLimiterPort,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<AuthenticatedRequest>();
    const authenticated = getAuthenticatedApiKey(request);

    const decision = await this.limiter.consume({
      organizationId: authenticated.organizationId,
      apiKeyId: authenticated.apiKeyId,
      rateLimitRpm: authenticated.rateLimitRpm,
      ...(authenticated.sandboxRateLimitRpm === undefined
        ? {}
        : { sandboxRateLimitRpm: authenticated.sandboxRateLimitRpm }),
    });
    reportStanding(
      context.switchToHttp().getResponse<FastifyReply>(),
      decision.standing,
    );

    if (!decision.allowed) {
      recordRejected('rate_limit');
      throw rateLimitedError(decision.retryAfterMs);
    }

    return true;
  }
}
