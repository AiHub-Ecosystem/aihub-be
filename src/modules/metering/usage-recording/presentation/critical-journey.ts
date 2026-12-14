import type { OperationId } from '@/catalog/operations/operation-id';
import { publicRouteEntries, publicRouteFamily } from '@/catalog/public-routes';
import { compatibleRoutePaths } from '@/catalog/route-compatibility';

export type CriticalJourney =
  | 'graded_request'
  | 'authentication'
  | 'organization_management'
  | 'api_key_management';

const PUBLIC_ROUTE_ID_BY_SIGNATURE = new Map<string, string>(
  publicRouteEntries().flatMap(([routeId, route]) =>
    compatibleRoutePaths(routeId).map(
      (path) => [`${route.method} ${path}`, routeId] as const,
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
  if (routeId !== undefined && routeId.startsWith('auth.'))
    return 'authentication';
  if (routeId !== undefined && routeId.startsWith('organizations.apiKeys.')) {
    return 'api_key_management';
  }
  if (routeId !== undefined && routeId.startsWith('organizations.'))
    return 'organization_management';

  return undefined;
}
