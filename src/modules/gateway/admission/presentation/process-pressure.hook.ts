import type { FastifyInstance } from 'fastify';

import { createErrorEnvelope } from '@/common/errors/error-envelope';
import { outageRetryAfterMs } from '@/common/errors/retry-jitter';
import { markRequestAdmission } from '@/common/http/hooks/request-timing.hook';
import { recordRequestFailure } from '@/common/http/request-failure.recorder';
import { isRequestId } from '@/common/request-context/request-id';
import type {
  CapacityRefusalRecorder,
  ProcessPressurePort,
} from '@/modules/gateway/admission/application/process-pressure/process-pressure.port';
import { requestTierOf } from '@/modules/gateway/admission/application/shedding/request-tier';

/**
 * Refuses best-effort work while the local process is under pressure
 * (ADR-0255 section 7). Health probes, metrics and critical auth routes keep
 * their tier and answer as usual; `standard` work is untouched.
 *
 * Runs before the shedding guard, which reads a different source (downstream
 * saturation), so one refusal is attributed to exactly one reason.
 */
export function registerProcessPressureGuard(
  instance: Pick<FastifyInstance, 'addHook'>,
  pressure: ProcessPressurePort,
  record: CapacityRefusalRecorder = () => undefined,
): void {
  instance.addHook('onRequest', (request, reply, done) => {
    const tier = requestTierOf(
      request.method,
      request.routeOptions.url ?? request.url,
    );
    if (tier !== 'best-effort' || !pressure.hasActiveSignal()) {
      done();
      return;
    }

    // This reply never reaches the exception filter, so it records its own code
    // for the Request Completion Event and sets its own header.
    const retryAfterMs = outageRetryAfterMs();
    markRequestAdmission(request.raw);
    recordRequestFailure(request, 'SERVICE_OVERLOADED');
    record('process_pressure', tier);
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
