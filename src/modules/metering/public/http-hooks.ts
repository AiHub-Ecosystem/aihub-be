import type { FastifyInstance } from 'fastify';

import type { PublicApiMajorUsageSample } from '@/modules/metering/public-api-usage/application/public-api-major-usage';
import { recordPublicApiMajorUsage } from '@/modules/metering/public-api-usage/presentation/public-api-major-usage.hook';
import { writeRequestCompletion } from '@/modules/metering/usage-recording/presentation/request-completion-log.hook';
import {
  type RecordUndeliveredResponse,
  registerUndeliveredResponseHooks,
} from '@/modules/metering/usage-recording/presentation/undelivered-response.hook';

export { writeRequestCompletion } from '@/modules/metering/usage-recording/presentation/request-completion-log.hook';

/**
 * The completion log and the public-major usage sample in one `onResponse`
 * callback, in that order: both read the same metering evidence and route
 * template, so one registration serves both instead of two callbacks chained
 * by Fastify's hook runner. The sample recorder is absent in specs that run
 * the hooks without the Metering module's buffer.
 */
export function registerRequestCompletionHooks(
  instance: FastifyInstance,
  recordMajorUsage?: (sample: PublicApiMajorUsageSample) => void,
  recordUndelivered?: RecordUndeliveredResponse,
): void {
  const log = instance.log;

  // Undelivered responses (ADR-0258) watch the same lifecycle from the
  // abort side; the recorder is absent in specs without the Metering module.
  registerUndeliveredResponseHooks(instance, recordUndelivered);

  instance.addHook('onResponse', (request, reply, done) => {
    writeRequestCompletion(log, request, reply);
    if (recordMajorUsage !== undefined) {
      recordPublicApiMajorUsage(request, reply, recordMajorUsage);
    }
    done();
  });
}
