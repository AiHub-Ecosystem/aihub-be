import {
  PUBLIC_ROUTES,
  type PublicRouteId,
  publicRouteEntries,
} from '@/catalog/public-routes';
import { successorPathForRoute } from '@/catalog/route-compatibility';
import { internalError } from '@/common/errors/app-error';
import { toOpenApiPath } from '@/openapi/shared/openapi-path';
import { assertStatus } from './postman-scenarios';

export const COMPATIBLE_V2_FOLDER_NAME =
  'Public API /v2 (compatible route successors)';

function compatibleItem(routeId: PublicRouteId): Record<string, unknown> {
  const route = PUBLIC_ROUTES[routeId];
  const successorPath = successorPathForRoute(routeId);
  if (successorPath === undefined) {
    throw internalError(`${routeId} has no compatible successor`);
  }
  return {
    name: `${routeId} (${route.method} ${toOpenApiPath(successorPath)})`,
    request: {
      method: route.method,
      header: [],
      url: `{{baseUrl}}${toOpenApiPath(successorPath)}`,
      description: `Compatible successor for ${routeId}. The same handler serves ${toOpenApiPath(route.path)} and this path.`,
    },
    event: [
      {
        listen: 'test',
        script: {
          type: 'text/javascript',
          exec: [assertStatus(route.successStatus)],
        },
      },
    ],
  };
}

export function compatibleV2Folder(): Record<string, unknown> {
  const entries = publicRouteEntries().flatMap(([routeId]) =>
    successorPathForRoute(routeId) === undefined ? [] : [routeId],
  );
  return {
    name: COMPATIBLE_V2_FOLDER_NAME,
    description:
      'Compatible `/v2` successors generated from the public route catalog. Each request uses the same handler, operation ID, and contract as its `/v1` route; replace path variables and credentials before sending.',
    item: entries.map(compatibleItem),
  };
}
