import type { OperationId } from '@/catalog/operations/operation-id';
import {
  PUBLIC_ROUTES,
  publicRouteFamily,
  publicRoutePaths,
} from '@/catalog/public-routes';

export type CriticalJourney =
  | 'graded_request'
  | 'authentication'
  | 'organization_management'
  | 'api_key_management';

const PUBLIC_ROUTE_ID_BY_SIGNATURE = new Map<string, string>(
  Object.entries(PUBLIC_ROUTES).flatMap(([id, route]) =>
    publicRoutePaths(route).map(
      (path) => [`${route.method} ${path}`, id] as const,
    ),
  ),
);

export function gradingJobRouteForRequest(
  method: string,
  route: string,
): string | undefined {
  const routeMethod = method === 'HEAD' ? 'GET' : method;
  const id = PUBLIC_ROUTE_ID_BY_SIGNATURE.get(`${routeMethod} ${route}`);
  return id !== undefined && publicRouteFamily(id) === 'speaking.gradingJobs'
    ? id
    : undefined;
}

export function criticalJourneyForRequest(
  method: string,
  route: string,
  operation: OperationId | undefined,
): CriticalJourney | undefined {
  if (operation !== undefined) return 'graded_request';

  const routeId = PUBLIC_ROUTE_ID_BY_SIGNATURE.get(`${method} ${route}`);
  if (routeId?.startsWith('auth.')) return 'authentication';
  if (routeId?.startsWith('organizations.apiKeys.')) {
    return 'api_key_management';
  }
  if (routeId?.startsWith('organizations.')) return 'organization_management';

  return undefined;
}
