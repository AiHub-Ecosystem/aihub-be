import { registry } from './registry';

export { registry, secondsOf } from './registry';
export * from './argon2-metrics';
export * from './dispatch-attempts-metrics';
export * from './downstream-duration-metrics';
export * from './downstream-pool-metrics';
export * from './http-request-metrics';
export * from './identity-cache-metrics';
export * from './object-storage-metrics';
export * from './postgres-pool-metrics';
export * from './unmetered-results-metrics';

export const METRICS_ROUTE_PATH = '/metrics';

export async function getMetrics(): Promise<string> {
  return registry.metrics();
}

export function getMetricsContentType(): string {
  return registry.contentType;
}
