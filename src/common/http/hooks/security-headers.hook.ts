import type { FastifyInstance } from 'fastify';

import { publicApiMajorOf } from '@/catalog/majors/public-api-major';
import {
  PUBLIC_API_MAJORS,
  type PublicApiMajorDef,
  findPublicApiMajor,
} from '@/catalog/majors/public-api-majors';
import {
  OPERATION_CATALOG,
  type OperationDef,
} from '@/catalog/operations/operation-catalog';
import { operationEntries } from '@/catalog/operations/operation-id';
import { matchesPathTemplate } from '@/catalog/operations/path-template';
import {
  type PublicRouteDef,
  publicRouteEntries,
  publicRoutePaths,
} from '@/catalog/public-routes';
import { OPENAPI_DOCUMENT_ROUTES } from '@/catalog/public-routes/openapi-document-routes';
import {
  earlierSunset,
  knownPublicRoute,
  routeDocumentation,
  routeSuccessor,
  successorLink,
} from '@/catalog/route-compatibility';

const BASELINE_CONTENT_SECURITY_POLICY =
  "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";

const DEPRECATED_ROUTES: PublicRouteDef[] = publicRouteEntries()
  .map(([, route]) => route)
  .filter((route) => route.sunset !== undefined);

type DeprecatedRoute = Pick<PublicRouteDef, 'method' | 'path' | 'sunset'>;

const NO_STORE_ROUTES = new Set(
  [
    ...Object.values(OPENAPI_DOCUMENT_ROUTES),
    ...publicRouteEntries().map(([, route]) => route),
    ...operationEntries().map(([, operation]) => operation),
  ]
    .filter((route) => route.cacheControl?.value === 'no-store')
    .flatMap((route) =>
      publicRoutePaths(route).map((path) => `${route.method} ${path}`),
    ),
);

function matchDeprecatedRoute(
  method: string,
  url: string,
  deprecatedRoutes: readonly DeprecatedRoute[],
): DeprecatedRoute | undefined {
  const path = url.split('?')[0] ?? url;
  return deprecatedRoutes.find((route) => {
    if (route.method !== method) return false;
    const pattern = new RegExp(`^${route.path.replace(/:[^/]+/g, '[^/]+')}$`);
    return pattern.test(path);
  });
}

function formatHttpDate(date: string): string {
  return new Date(date).toUTCString();
}

interface SunsetNotice {
  readonly deprecationAt: string;
  readonly sunsetAt: string;
  readonly link?: string;
}

function routeNotice(
  route: DeprecatedRoute | undefined,
): SunsetNotice | undefined {
  const sunset = route?.sunset;
  if (sunset === undefined) return undefined;
  const target =
    sunset.successorRouteId === undefined
      ? undefined
      : routeDocumentation(sunset.successorRouteId);
  return {
    deprecationAt: sunset.deprecationAt,
    sunsetAt: sunset.sunsetAt,
    ...(target === undefined ? {} : { link: successorLink(target) }),
  };
}

/** A major's sunset covers every route under it, dispatch routes included. */
function majorNotice(
  method: string,
  routeTemplate: string | undefined,
  majors: readonly PublicApiMajorDef[],
): SunsetNotice | undefined {
  const major =
    routeTemplate === undefined ? undefined : publicApiMajorOf(routeTemplate);
  const sunset =
    major === undefined ? undefined : findPublicApiMajor(major, majors)?.sunset;
  if (sunset === undefined) return undefined;
  const route =
    routeTemplate === undefined
      ? undefined
      : knownPublicRoute(method, routeTemplate);
  const target =
    route === undefined || publicApiMajorOf(route.path) !== major
      ? undefined
      : routeSuccessor(route.id);
  return {
    deprecationAt: sunset.deprecationAt,
    sunsetAt: sunset.sunsetAt,
    ...(target === undefined ? {} : { link: successorLink(target) }),
  };
}

export function registerSecurityHeaders(
  instance: FastifyInstance,
  deprecatedRoutes: readonly DeprecatedRoute[] = DEPRECATED_ROUTES,
  majors: readonly PublicApiMajorDef[] = PUBLIC_API_MAJORS,
): void {
  instance.addHook('onSend', (request, reply, payload, done) => {
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('Referrer-Policy', 'no-referrer');
    if (!reply.hasHeader('content-security-policy')) {
      reply.header('Content-Security-Policy', BASELINE_CONTENT_SECURITY_POLICY);
    }
    if (!reply.hasHeader('x-frame-options')) {
      reply.header('X-Frame-Options', 'DENY');
    }

    const routeMethod = request.method === 'HEAD' ? 'GET' : request.method;
    const routePath = request.routeOptions.url;
    if (
      NO_STORE_ROUTES.has(`${routeMethod} ${routePath}`) ||
      (routePath !== undefined &&
        (Object.values(OPERATION_CATALOG) as OperationDef[]).some(
          (operation) =>
            operation.cacheControl?.value === 'no-store' &&
            operation.method === routeMethod &&
            matchesPathTemplate(operation.path, routePath),
        ))
    ) {
      reply.header('Cache-Control', 'no-store');
    }

    const notice = earlierSunset(
      routeNotice(
        matchDeprecatedRoute(routeMethod, request.url, deprecatedRoutes),
      ),
      majorNotice(routeMethod, request.routeOptions.url, majors),
    );
    if (notice !== undefined) {
      if (!reply.hasHeader('deprecation')) {
        const deprecationTimestamp = Math.floor(
          Date.parse(notice.deprecationAt) / 1000,
        );
        reply.header('Deprecation', `@${deprecationTimestamp}`);
      }
      if (!reply.hasHeader('sunset')) {
        reply.header('Sunset', formatHttpDate(notice.sunsetAt));
      }
      if (notice.link !== undefined && !reply.hasHeader('link')) {
        reply.header('Link', notice.link);
      }
    }

    done(null, payload);
  });
}

export { BASELINE_CONTENT_SECURITY_POLICY };
