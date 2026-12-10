import type { FastifyInstance } from 'fastify';

import type { PublicApiMajorUsageSample } from '@/modules/metering/public-api-usage/application/public-api-major-usage';
import { recordPublicApiMajorUsage } from '@/modules/metering/public-api-usage/presentation/public-api-major-usage.hook';
import { writeRequestCompletion } from '@/modules/metering/usage-recording/presentation/request-completion-log.hook';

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
): void {
  const log = instance.log;

  instance.addHook('onResponse', (request, reply, done) => {
    writeRequestCompletion(log, request, reply);
    if (recordMajorUsage !== undefined) {
      recordPublicApiMajorUsage(request, reply, recordMajorUsage);
    }
    done();
  });
}
