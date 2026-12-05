import type { FastifyInstance } from 'fastify';

import { createErrorEnvelope } from '@/common/errors/error-envelope';
import { outageRetryAfterMs } from '@/common/errors/retry-jitter';
import { markRequestAdmission } from '@/common/http/hooks/request-timing.hook';
import { recordRequestFailure } from '@/common/http/request-failure.recorder';
import { isRequestId } from '@/common/request-context/request-id';
import {
  type RequestTier,
  requestTierOf,
  shedsAtLevel,
} from '@/modules/gateway/admission/application/shedding/request-tier';
import type { SheddingLevelPort } from '@/modules/gateway/admission/application/shedding/shedding-level.port';

/** A refusal costs one tier lookup and one small reply, before any body is read. */
export function registerSheddingGuard(
  instance: Pick<FastifyInstance, 'addHook'>,
  level: SheddingLevelPort,
  record: (tier: RequestTier, outcome: 'admitted' | 'shed') => void = () =>
    undefined,
): void {
  instance.addHook('onRequest', (request, reply, done) => {
    // Fastify's own resolved template, so a percent-encoded spelling of a
    // route (`/%71uestions`) takes the tier of the route it actually hits
    // instead of falling back to `critical`. An unmatched route has none and
    // keeps the raw URL's fallback.
    const tier = requestTierOf(
      request.method,
      request.routeOptions.url ?? request.url,
    );
    if (!shedsAtLevel(tier, level.current())) {
      record(tier, 'admitted');
      done();
      return;
    }

    // This reply never reaches the exception filter, so the refusal records its
    // own code for the Request Completion Event and sets its own header.
    const retryAfterMs = outageRetryAfterMs();
    markRequestAdmission(request.raw);
    recordRequestFailure(request, 'SERVICE_OVERLOADED');
    record(tier, 'shed');
    reply
      .code(503)
      .header('Retry-After', String(Math.ceil(retryAfterMs / 1_000)))
      .send(
        createErrorEnvelope({
          code: 'SERVICE_OVERLOADED',
          message: 'Service is temporarily overloaded',
          requestId: isRequestId(request.id) ? request.id : 'unknown',
          retryable: true,
          retryAfterMs,
        }),
      );
  });
}
