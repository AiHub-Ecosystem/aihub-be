import { internalError } from '@/common/errors/app-error';
import { publicApiMajorOf } from './majors/public-api-major';
import {
  OPERATION_CATALOG,
  type OperationDef,
} from './operations/operation-catalog';
import { type OperationId, operationEntries } from './operations/operation-id';
import { matchesPathTemplate } from './operations/path-template';
import {
  type CallerAuth,
  PUBLIC_ROUTES,
  type PublicRouteDef,
  type PublicRouteId,
  isPublicRouteId,
  publicRouteEntries,
  publicRouteFamily,
  publicRoutePaths,
} from './public-routes';

export type RouteId = OperationId | PublicRouteId;

export interface RouteSuccessor {
  readonly id: RouteId;
  readonly method: string;
  readonly path: string;
  readonly major: number;
  readonly docs: string;
}

export interface RouteCompatibilityEntry {
  readonly major: number | undefined;
  readonly routeId: RouteId;
  readonly method: string;
  readonly path: string;
  readonly successor: RouteSuccessor | null;
  readonly clientImpact: string | null;
  readonly callerType: CallerAuth;
  readonly openApiLocation: string;
  readonly integrationGuideSection: string;
  readonly customerWebDependency: 'unknown-until-customer-web-manifest';
  readonly rollbackTarget: string | null;
  readonly flowDependencies: readonly (RouteSuccessor | null)[];
}

const PUBLIC_ROUTE_ENTRIES = publicRouteEntries();
const OPERATION_ENTRIES = operationEntries();

interface OperationSuccessor {
  readonly operationId: OperationId | null;
  readonly impact: string;
}

// Operation successors live beside the compatibility matrix so both ids are
// checked against their catalogs at compile time; OperationId is keyof the
// operation catalog, so it cannot be referenced from inside that catalog.
const OPERATION_SUCCESSORS: Readonly<
  Partial<Record<OperationId, OperationSuccessor>>
> = {
  'writing.task1.grade': {
    operationId: 'writing.v2.task1.grade',
    impact:
      'Migrate to the Writing v3 response contract described in ADR-0143.',
  },
  'writing.task2.grade': {
    operationId: 'writing.v2.task2.grade',
    impact:
      'Migrate to the Writing v3 response contract described in ADR-0143.',
  },
  'speaking.grading': {
    operationId: 'speaking.v2.question-grading',
    impact:
      'Migrate multipart grading to the Speaking v2.4 question contract in ADR-0138.',
  },
  'speaking.grading-json': {
    operationId: null,
    impact:
      'Retires with v1 under ADR-0138. Upload audio and use the v2 grading-job flow, which has a different request and response contract.',
  },
};

const OPERATION_SUCCESSOR_BY_ID: ReadonlyMap<RouteId, OperationSuccessor> =
  new Map(
    operationEntries().flatMap(([id]) => {
      const successor = OPERATION_SUCCESSORS[id];
      return successor === undefined ? [] : [[id, successor] as const];
    }),
  );

/** Client impact for a retired route with an explicit retirement decision. */
export function clientImpactForRoute(id: RouteId): string | undefined {
  return OPERATION_SUCCESSOR_BY_ID.get(id)?.impact;
}

function documentationTarget(
  id: RouteId,
  method: string,
  path: string,
): RouteSuccessor {
  const major = publicApiMajorOf(path);
  if (major === undefined) throw internalError(`Unversioned successor ${id}`);
  return { id, method, path, major, docs: `/docs?version=v${major}#${id}` };
}

/** Resolve only a successor explicitly declared in either public catalog. */
export function routeSuccessor(id: RouteId): RouteSuccessor | undefined {
  if (isPublicRouteId(id)) {
    const route: PublicRouteDef = PUBLIC_ROUTES[id];
    return route.successorPath === undefined
      ? undefined
      : documentationTarget(id, route.method, route.successorPath);
  }

  const targetId = OPERATION_SUCCESSOR_BY_ID.get(id)?.operationId;
  if (targetId === undefined || targetId === null) return undefined;
  const target = OPERATION_CATALOG[targetId];
  if (target === undefined)
    throw internalError(`Missing route successor ${targetId}`);
  return documentationTarget(targetId, target.method, target.path);
}

/** Resolve the direct catalog location named by route-level sunset metadata. */
export function routeDocumentation(id: RouteId): RouteSuccessor | undefined {
  if (isPublicRouteId(id)) {
    const route = PUBLIC_ROUTES[id];
    return documentationTarget(id, route.method, route.path);
  }
  const operation = OPERATION_CATALOG[id];
  return operation === undefined
    ? undefined
    : documentationTarget(id, operation.method, operation.path);
}

export function successorLink(target: RouteSuccessor): string {
  return `<${target.docs}>; rel="successor-version"; title="${target.id}"`;
}

/** The earlier sunset chooses the successor; deprecation is independently earliest. */
export function earlierSunset<
  T extends { readonly deprecationAt: string; readonly sunsetAt: string },
>(route: T | undefined, major: T | undefined): T | undefined {
  if (route === undefined || major === undefined) return route ?? major;
  const first =
    Date.parse(major.sunsetAt) < Date.parse(route.sunsetAt) ? major : route;
  return {
    ...first,
    deprecationAt:
      Date.parse(major.deprecationAt) < Date.parse(route.deprecationAt)
        ? major.deprecationAt
        : route.deprecationAt,
  };
}

type CatalogRoute = (PublicRouteDef | OperationDef) & { readonly id: RouteId };
const CATALOG_ROUTES: readonly CatalogRoute[] = [
  ...PUBLIC_ROUTE_ENTRIES.map(([id, route]) => ({ id, ...route })),
  ...OPERATION_ENTRIES.map(([id, operation]) => ({
    id,
    ...operation,
  })),
];

export function knownPublicRoute(
  method: string,
  url: string,
): CatalogRoute | undefined {
  const routeMethod = method === 'HEAD' ? 'GET' : method;
  const path = url.split('?')[0] ?? url;
  return CATALOG_ROUTES.find(
    (route) =>
      route.method === routeMethod &&
      publicRoutePaths(route).some((template) =>
        matchesPathTemplate(template, path),
      ),
  );
}

const UPLOAD_FLOW_DEPENDENCIES: ReadonlyMap<RouteId, readonly PublicRouteId[]> =
  new Map<RouteId, readonly PublicRouteId[]>([
    [
      'speaking.gradingJobs.create',
      ['speaking.audioUploads.create', 'speaking.audioUploads.complete'],
    ],
    [
      'writing.v2.task1.grade',
      ['writing.chartUploads.create', 'writing.chartUploads.complete'],
    ],
    [
      'writing.v2.micro-exercises.create',
      ['writing.chartUploads.create', 'writing.chartUploads.complete'],
    ],
    [
      'writing.v2.practice-sessions.micro-exercises.create',
      ['writing.chartUploads.create', 'writing.chartUploads.complete'],
    ],
    [
      'writing.v2.long-writing-exercises.create',
      ['writing.chartUploads.create', 'writing.chartUploads.complete'],
    ],
  ]);

function rollbackPath(method: string, path: string): string | null {
  const predecessor = CATALOG_ROUTES.find(
    (candidate) =>
      candidate.method === method &&
      routeSuccessor(candidate.id)?.path === path,
  );
  return predecessor?.path ?? (publicApiMajorOf(path) === 1 ? path : null);
}

function integrationGuideLocation(route: CatalogRoute): string {
  const family =
    publicRouteFamily(route.id) ??
    ('family' in route ? route.family : undefined);
  if (family?.startsWith('speaking')) {
    return 'docs/integration-guide.md#moving-speaking-from-v1-to-v2';
  }
  if (family?.startsWith('writing')) {
    return 'docs/integration-guide.md#3d-writing-task-1-chart-uploads';
  }
  if (family === 'auth' || family === 'auth.webSessions') {
    return 'docs/integration-guide.md#aihub-account-login-through-the-customer-web-bff';
  }
  if (family === 'sandbox') {
    return 'docs/integration-guide.md#3a-demo-sandbox-testing-without-a-signing-key';
  }
  return 'docs/integration-guide.md#4-endpoints';
}

/** Derived route inventory; Customer Web evidence remains owned by its repository. */
export function routeCompatibilityMatrix(): readonly RouteCompatibilityEntry[] {
  return CATALOG_ROUTES.flatMap((route) =>
    publicRoutePaths(route).map((path) => {
      const major = publicApiMajorOf(path);
      const successor =
        path === route.path ? routeSuccessor(route.id) : undefined;
      const clientImpact = clientImpactForRoute(route.id) ?? null;
      if (major === 1 && successor === undefined && clientImpact === null) {
        throw internalError(
          `${route.id} has no v2 successor or retirement impact`,
        );
      }

      const flowDependencies = UPLOAD_FLOW_DEPENDENCIES.get(route.id);

      return {
        major,
        routeId: route.id,
        method: route.method,
        path,
        successor: successor ?? null,
        clientImpact,
        callerType: 'callerAuth' in route ? route.callerAuth : 'api-key',
        openApiLocation: major === undefined ? '' : `/openapi/v${major}.json`,
        integrationGuideSection: integrationGuideLocation(route),
        customerWebDependency: 'unknown-until-customer-web-manifest',
        rollbackTarget: rollbackPath(route.method, path),
        flowDependencies: (flowDependencies ?? []).map(
          (id) => routeSuccessor(id) ?? null,
        ),
      };
    }),
  );
}
