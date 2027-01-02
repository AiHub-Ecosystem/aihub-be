import { publicApiMajorOf } from '@/catalog/majors/public-api-major';
import {
  type PublicApiMajorDef,
  latestPublicApiMajor,
} from '@/catalog/majors/public-api-majors';
import {
  OPERATION_CATALOG,
  type OperationDef,
  meteredGetPaths,
} from '@/catalog/operations/operation-catalog';
import {
  type PublicRouteDef,
  type PublicRouteId,
  publicRouteEntries,
} from '@/catalog/public-routes';
import {
  earlierSunset,
  routeSuccessor,
  successorPathForRoute,
} from '@/catalog/route-compatibility';
import { isRecord } from '@/common/is-record';
import { PUBLIC_API_SERVERS } from '@/config/runtime-configuration';
import { OrganizationIdSchema } from '@/contracts/organization/organization-id';
import { WEB_SESSION_CLIENT_SECRET_HEADER } from '@/modules/auth/public/client-secret-header';
import { REFRESH_COOKIE_NAME } from '@/modules/auth/public/web-sessions';
import { localAuthPathItems } from '@/openapi/path-items/openapi-local-auth-path-items';
import {
  sandboxAssertionPathItem,
  sandboxDemoKeyValidationPathItem,
  sandboxTrialPathItem,
} from '@/openapi/path-items/openapi-sandbox-path-items';
import { webSessionPathItems } from '@/openapi/path-items/openapi-web-session-path-items';
import {
  RETRY_AFTER_HEADER,
  buildErrorResponses,
  errorsByStatus,
} from '@/openapi/schemas/openapi-error-responses';
import { extendPublicResponseSchemas } from '@/openapi/schemas/openapi-response-schemas';
import { toOpenApiPath } from '@/openapi/shared/openapi-path';
import {
  CORRELATION_ID_PARAMETER,
  OPTIONAL_USER_IDENTITY_PARAMETER,
  USER_IDENTITY_PARAMETER,
  operationToPathItem,
  publicRouteToPathItem,
  routePathOf,
} from '@/openapi/shared/openapi-shared';

const OPENAPI_VERSION = '3.1.0';

function addPublicRoute(
  paths: Record<string, unknown>,
  routeId: PublicRouteId,
): void {
  const path = routePathOf(routeId);
  paths[path] = {
    ...(isRecord(paths[path]) ? paths[path] : {}),
    ...publicRouteToPathItem(routeId),
  };
}

// Manual because a generated HEAD operation needs bodyless copies of each GET response.
function addHeadOperations(
  paths: Record<string, unknown>,
  excludedPaths: ReadonlySet<string>,
): void {
  for (const [path, pathItem] of Object.entries(paths)) {
    if (
      excludedPaths.has(path) ||
      !isRecord(pathItem) ||
      !isRecord(pathItem['get']) ||
      pathItem['head'] !== undefined
    ) {
      continue;
    }

    const getOperation = pathItem['get'];
    const getResponses = isRecord(getOperation['responses'])
      ? getOperation['responses']
      : {};
    const responses = Object.fromEntries(
      Object.entries(getResponses).map(([status, response]) => {
        const headers = isRecord(response)
          ? response['$ref'] === '#/components/responses/AuthRateLimited'
            ? { 'Retry-After': RETRY_AFTER_HEADER }
            : response['headers']
          : undefined;
        return [
          status,
          {
            description:
              status === '200'
                ? 'Success; same headers as GET, without a response body.'
                : 'Same status as GET, without a response body.',
            ...(headers === undefined ? {} : { headers }),
          },
        ];
      }),
    );

    pathItem['head'] = {
      ...getOperation,
      operationId: `${String(getOperation['operationId'])}.head`,
      summary: 'Retrieve response headers',
      description:
        'Returns the same status and headers as GET without a response body.',
      // Scalar hides the entity from the reference; the route still answers HEAD.
      'x-internal': true,
      responses,
    };
  }
}

/** One major's contract: only its `/vN/...` routes, at its contract version. */
export function buildOpenApiDocument(
  major: PublicApiMajorDef = latestPublicApiMajor(),
  operationCatalog: Readonly<Record<string, OperationDef>> = OPERATION_CATALOG,
  publicRoutes: readonly (readonly [
    PublicRouteId,
    PublicRouteDef,
  ])[] = publicRouteEntries(),
): unknown {
  const paths: Record<string, unknown> = {};
  const groupedErrors = errorsByStatus();

  for (const [operationId, operation] of Object.entries(operationCatalog)) {
    paths[operation.path] = {
      ...(paths[operation.path] as Record<string, unknown> | undefined),
      ...operationToPathItem(operationId, operation, groupedErrors),
    };
  }

  paths[routePathOf('sandbox.assertions.mint')] =
    sandboxAssertionPathItem(groupedErrors);
  paths[routePathOf('sandbox.demo-key.validate')] =
    sandboxDemoKeyValidationPathItem(groupedErrors);
  paths[routePathOf('sandbox.demo-key.trial')] =
    sandboxTrialPathItem(groupedErrors);
  for (const [routeId, route] of publicRoutes) {
    if (route.openApi !== undefined) addPublicRoute(paths, routeId);
  }
  Object.assign(paths, localAuthPathItems());
  Object.assign(paths, webSessionPathItems());
  for (const [routeId, route] of publicRoutes) {
    const successorPath = successorPathForRoute(routeId);
    if (successorPath === undefined) continue;
    const source = paths[toOpenApiPath(route.path)];
    if (!isRecord(source)) continue;
    const method = route.method.toLowerCase();
    const target = toOpenApiPath(successorPath);
    paths[target] = {
      ...(isRecord(paths[target]) ? paths[target] : {}),
      [method]: structuredClone(source[method]),
    };
  }
  const excludedHeadPaths = new Set(
    [...meteredGetPaths(operationCatalog)].map(toOpenApiPath),
  );
  addHeadOperations(paths, excludedHeadPaths);

  const errorResponses = buildErrorResponses(groupedErrors, major.major === 2);

  for (const [routeId, route] of publicRoutes) {
    if (route.sunset === undefined) continue;
    const item = paths[toOpenApiPath(route.path)] as
      | Record<string, unknown>
      | undefined;
    if (item !== undefined) {
      item['x-deprecated-sunset'] = earlierSunset(
        { ...route.sunset, successorRouteId: route.sunset.successorRouteId },
        major.sunset === undefined
          ? undefined
          : {
              deprecationAt: major.sunset.deprecationAt,
              sunsetAt: major.sunset.sunsetAt,
              successorRouteId: routeSuccessor(routeId)?.id,
              rationale: route.sunset.rationale,
            },
      );
    }
  }

  const document = {
    openapi: OPENAPI_VERSION,
    ...(major.sunset === undefined
      ? {}
      : {
          'x-api-major-lifecycle': {
            deprecationAt: major.sunset.deprecationAt,
            sunsetAt: major.sunset.sunsetAt,
            successorMajor: major.sunset.successor,
            successorDocs: `/docs?version=v${major.sunset.successor}`,
          },
        }),
    info: {
      title: 'AIHUB API',
      version: major.contractVersion,
    },
    servers: PUBLIC_API_SERVERS.map(({ hostname, description }) => ({
      url: `https://${hostname}`,
      description,
    })),
    security: [{ ApiKeyAuth: [] }],
    components: {
      securitySchemes: {
        ApiKeyAuth: {
          type: 'apiKey',
          in: 'header',
          name: 'X-API-Key',
          description:
            'Organization credential. Identifies the organization; does not identify an individual end user.',
        },
        BearerAuth: {
          type: 'http',
          scheme: 'bearer',
          bearerFormat: 'JWT',
          description: 'User Access JWT for protected user-facing routes.',
        },
        ...(major.major === 1 || major.major === 2
          ? {
              DpopAuth: {
                type: 'http',
                scheme: 'DPoP',
                description:
                  'DPoP-bound User Access JWT. Send a matching proof in the DPoP header.',
              },
            }
          : {}),
        RefreshCookie: {
          type: 'apiKey',
          in: 'cookie',
          name: REFRESH_COOKIE_NAME,
          description:
            'Host-only Secure HttpOnly cookie containing the opaque refresh credential.',
        },
        BffClientSecret: {
          type: 'apiKey',
          in: 'header',
          name: WEB_SESSION_CLIENT_SECRET_HEADER,
          description:
            'Server-to-server only, Customer Web BFF. Static client secret proving the caller is the AIHUB-owned Customer Web backend. Not a browser credential and not an Organization key: a browser never sends it, and these routes are not for a browser to call.',
        },
      },
      parameters: {
        CorrelationId: CORRELATION_ID_PARAMETER,
        UserIdentity: USER_IDENTITY_PARAMETER,
        OptionalUserIdentity: OPTIONAL_USER_IDENTITY_PARAMETER,
      },
      schemas: { OrganizationId: OrganizationIdSchema },
      responses: errorResponses,
    },
    paths: Object.fromEntries(
      Object.entries(paths).filter(
        ([path]) => publicApiMajorOf(path) === major.major,
      ),
    ),
  };

  extendPublicResponseSchemas(document);
  return document;
}
