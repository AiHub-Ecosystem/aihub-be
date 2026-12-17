import type { FastifyReply } from 'fastify';

import { RATE_WINDOW_MS } from '@/modules/gateway/admission/application/rate-limit-window';
import type { RateLimitStanding } from '@/modules/gateway/admission/application/rate-limiter.port';

/** The Organization's shared allowance reported in the RateLimit fields. */
export function reportStanding(
  reply: FastifyReply,
  standing: RateLimitStanding | undefined,
): void {
  if (standing === undefined) return;
  reply.header(
    'RateLimit-Policy',
    `"organization";q=${standing.limit};w=${RATE_WINDOW_MS / 1_000}`,
  );
  reply.header(
    'RateLimit',
    `"organization";r=${standing.remaining};t=${Math.ceil(standing.resetInMs / 1_000)}`,
  );
}
