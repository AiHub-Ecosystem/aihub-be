import {
  type CompatiblePublicRoute,
  compatiblePublicRoutes,
} from '@/catalog/public-routes';
import { toOpenApiPath } from '@/openapi/shared/openapi-path';
import { assertStatus } from './postman-scenarios';

export const COMPATIBLE_V2_FOLDER_NAME =
  'Public API /v2 (compatible route successors)';

function compatibleItem(entry: CompatiblePublicRoute): Record<string, unknown> {
  const { id: routeId, route, successorPath } = entry;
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
  const entries = compatiblePublicRoutes();
  return {
    name: COMPATIBLE_V2_FOLDER_NAME,
    description:
      'Compatible `/v2` successors generated from the public route catalog. Each request uses the same handler, operation ID, and contract as its `/v1` route; replace path variables and credentials before sending.',
    item: entries.map(compatibleItem),
  };
}
