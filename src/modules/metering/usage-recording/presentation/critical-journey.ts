import { isModelOperation } from '@/catalog/operations/operation-catalog';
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
  if (operation !== undefined) {
    return isModelOperation(operation) ? 'graded_request' : undefined;
  }

  const routeId = PUBLIC_ROUTE_ID_BY_SIGNATURE.get(`${method} ${route}`);
  if (routeId?.startsWith('auth.') === true) return 'authentication';
  if (routeId?.startsWith('organizations.apiKeys.') === true) {
    return 'api_key_management';
  }
  if (routeId?.startsWith('organizations.') === true)
    return 'organization_management';

  return undefined;
}
