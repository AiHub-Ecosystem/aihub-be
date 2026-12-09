import { Registry } from '@prometheus-io/client';

import { registerProcessRuntimeMetrics } from './process-runtime-metrics';

/**
 * Shared metric registry. Protection rejection and Redis failure counters live
 * in `rejected-metric.ts` and `redis-unavailable-metric.ts`. A module that owns
 * a metric family registers it here from its own code: the email delivery
 * metrics live in Auth, the critical-journey metrics in Metering, and the
 * downstream breaker and concurrency metrics in Gateway.
 */
export const registry = new Registry();
registerProcessRuntimeMetrics(registry);

export function secondsOf(milliseconds: number): number | undefined {
  return Number.isFinite(milliseconds) && milliseconds >= 0
    ? milliseconds / 1000
    : undefined;
}
