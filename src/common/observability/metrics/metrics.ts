import { refreshRegisteredMetrics } from './metrics-refresh';
import { refreshPostgresPoolStats } from './postgres-pool-metrics';
import { registry } from './registry';

export { registry, secondsOf } from './registry';
export * from './argon2-metrics';
export * from './collector-metrics';
export * from './downstream-duration-metrics';
export * from './http-request-metrics';
export * from './identity-cache-metrics';
export * from './postgres-pool-metrics';

export const METRICS_ROUTE_PATH = '/metrics';

export async function getMetrics(): Promise<string> {
  await Promise.all([refreshPostgresPoolStats(), refreshRegisteredMetrics()]);
  return registry.metrics();
}

export function getMetricsContentType(): string {
  return registry.contentType;
}
