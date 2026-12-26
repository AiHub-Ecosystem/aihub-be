import {
  type CanActivate,
  type ExecutionContext,
  Inject,
  Injectable,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { FastifyReply } from 'fastify';

import { recordRejected } from '@/common/observability/metrics/rejected-metric';
import { getAuthenticatedApiKey } from '@/common/security/authenticated-request';
import { rateLimitedError } from '@/modules/gateway/admission/application/rate-limited-error';
import {
  RATE_LIMITER,
  type RateLimiterPort,
  SANDBOX_EMBED_RATE_LIMIT_RPM,
} from '@/modules/gateway/admission/application/rate-limiter.port';
import type { AuthenticatedRequest } from '@/modules/gateway/shared/presentation/authenticated-request';
import { reportStanding } from './rate-limit-standing';

/**
 * A Sandbox session route that reaches no AI provider declares this metadata to
 * spend the Sandbox embed bound instead of the per-key cap (ADR-0283 decision
 * 12). Without it the per-key cap applies, so a new session route keeps the
 * 5-per-minute limit until its own issue decides otherwise.
 */
export const SANDBOX_EMBED_RATE_LIMIT = 'aihub:sandbox-embed-rate-limit';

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
    @Inject(Reflector)
    private readonly reflector: Reflector,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<AuthenticatedRequest>();
    const authenticated = getAuthenticatedApiKey(request);
    const embedBound = this.reflector.getAllAndOverride<boolean>(
      SANDBOX_EMBED_RATE_LIMIT,
      [context.getHandler(), context.getClass()],
    );
    const sandboxBound =
      authenticated.sandboxRateLimitRpm === undefined
        ? undefined
        : embedBound
          ? 'embed'
          : authenticated.sandboxRateLimitRpm;

    const decision = await this.limiter.consume({
      organizationId: authenticated.organizationId,
      apiKeyId: authenticated.apiKeyId,
      rateLimitRpm: authenticated.rateLimitRpm,
      ...(sandboxBound === undefined
        ? {}
        : sandboxBound === 'embed'
          ? { sandboxEmbedRateLimitRpm: SANDBOX_EMBED_RATE_LIMIT_RPM }
          : { sandboxRateLimitRpm: sandboxBound }),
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
