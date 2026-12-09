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

// Successor metadata lives beside the compatibility matrix so route and
// operation ids are checked against their catalogs at compile time.
const PUBLIC_ROUTE_SUCCESSORS: Readonly<
  Partial<Record<PublicRouteId, string>>
> = {
  'auth.change_password': '/v2/auth/change-password',
  'auth.close_account': '/v2/auth/close-account',
  'auth.forgot_password': '/v2/auth/forgot-password',
  'auth.login': '/v2/auth/login',
  'auth.logout': '/v2/auth/logout',
  'auth.mfa.enrollment': '/v2/auth/mfa/enrollment',
  'auth.mfa.enrollment.confirm': '/v2/auth/mfa/enrollment/confirm',
  'auth.mfa.recovery_codes.regenerate':
    '/v2/auth/mfa/recovery-codes/regenerate',
  'auth.mfa.remove': '/v2/auth/mfa',
  'auth.mfa.status': '/v2/auth/mfa',
  'auth.refresh': '/v2/auth/refresh',
  'auth.register': '/v2/auth/register',
  'auth.resend_verification': '/v2/auth/resend-verification',
  'auth.reset_password': '/v2/auth/reset-password',
  'auth.user_access_tokens.revoke': '/v2/auth/user-access-tokens/revoke',
  'auth.verify_email': '/v2/auth/verify-email',
  'auth.web_sessions.create': '/v2/auth/web-sessions',
  'auth.web_sessions.exchange': '/v2/auth/web-sessions/exchange',
  'auth.web_sessions.logout': '/v2/auth/web-sessions/logout',
  'auth.web_sessions.verification': '/v2/auth/web-sessions/verification',
  'me.avatar.read': '/v2/me/avatar',
  'me.avatar.remove': '/v2/me/avatar',
  'me.avatar.uploads.complete': '/v2/me/avatar/uploads/:assetId/complete',
  'me.avatar.uploads.create': '/v2/me/avatar/uploads',
  'me.profile.read': '/v2/me',
  'organizations.apiKeys.create': '/v2/organizations/:organizationId/api-keys',
  'organizations.apiKeys.list': '/v2/organizations/:organizationId/api-keys',
  'organizations.apiKeys.revoke':
    '/v2/organizations/:organizationId/api-keys/:apiKeyId',
  'organizations.apiKeys.rotate':
    '/v2/organizations/:organizationId/api-keys/:apiKeyId/rotate',
  'organizations.auditEvents.list':
    '/v2/organizations/:organizationId/audit-events',
  'organizations.create': '/v2/organizations',
  'organizations.identityConfig.read':
    '/v2/organizations/:organizationId/identity-config',
  'organizations.identityConfig.set':
    '/v2/organizations/:organizationId/identity-config',
  'organizations.invitations.accept': '/v2/organizations/invitations/accept',
  'organizations.invitations.create':
    '/v2/organizations/:organizationId/invitations',
  'organizations.invitations.list':
    '/v2/organizations/:organizationId/invitations',
  'organizations.invitations.revoke':
    '/v2/organizations/:organizationId/invitations/:invitationId',
  'organizations.me.members.list': '/v2/organizations/me/members',
  'organizations.members.change_role':
    '/v2/organizations/:organizationId/members/:username',
  'organizations.members.disable':
    '/v2/organizations/:organizationId/members/:username',
  'organizations.members.list': '/v2/organizations/:organizationId/members',
  'organizations.members.transfer':
    '/v2/organizations/:organizationId/members/:username/transfer',
  'organizations.rename': '/v2/organizations/:organizationId',
  'sandbox.assertions.mint': '/v2/sandbox/assertions',
  'sandbox.demo-key.trial': '/v2/sandbox/demo/api-keys/trial',
  'sandbox.demo-key.validate': '/v2/sandbox/demo/api-keys/validate',
  'speaking.audioUploads.complete':
    '/v2/speaking/audio/uploads/:assetId/complete',
  'speaking.audioUploads.create': '/v2/speaking/audio/uploads',
  'speaking.audioUploads.refresh':
    '/v2/speaking/audio/uploads/:assetId/refresh',
  'speaking.questions': '/v2/ielts/speaking/questions',
  'writing.chartUploads.complete':
    '/v2/ielts/writing/task1/chart-uploads/:assetId/complete',
  'writing.chartUploads.create': '/v2/ielts/writing/task1/chart-uploads',
  'writing.chartUploads.refresh':
    '/v2/ielts/writing/task1/chart-uploads/:assetId/refresh',
};

const PUBLIC_ROUTE_SUCCESSOR_BY_ID: ReadonlyMap<PublicRouteId, string> =
  new Map(
    publicRouteEntries().flatMap(([id]) => {
      const successorPath = PUBLIC_ROUTE_SUCCESSORS[id];
      return successorPath === undefined ? [] : [[id, successorPath] as const];
    }),
  );

/** Compatible successor path for a non-dispatch public route, when declared. */
export function successorPathForRoute(id: PublicRouteId): string | undefined {
  return PUBLIC_ROUTE_SUCCESSOR_BY_ID.get(id);
}

/** All paths served by one compatible public-route handler. */
export function compatibleRoutePaths(id: PublicRouteId): string[] {
  const route = PUBLIC_ROUTES[id];
  const successorPath = successorPathForRoute(id);
  return successorPath === undefined
    ? [route.path]
    : [route.path, successorPath];
}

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
    const successorPath = successorPathForRoute(id);
    return successorPath === undefined
      ? undefined
      : documentationTarget(id, route.method, successorPath);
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
      (isPublicRouteId(route.id)
        ? compatibleRoutePaths(route.id)
        : [route.path]
      ).some((template) => matchesPathTemplate(template, path)),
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
    (isPublicRouteId(route.id)
      ? compatibleRoutePaths(route.id)
      : [route.path]
    ).map((path) => {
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
