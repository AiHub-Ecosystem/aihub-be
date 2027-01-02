import { internalError } from '@/common/errors/app-error';
import { publicApiMajorOf } from './majors/public-api-major';
import {
  OPERATION_CATALOG,
  type OperationDef,
  meteredGetPaths,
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

type RouteSuccessorMetadata =
  | { readonly kind: 'path'; readonly successorPath: string }
  | {
      readonly kind: 'operation';
      readonly operationId: OperationId | null;
      readonly impact: string;
    };

// Successor metadata lives beside the compatibility matrix so route and
// operation ids are checked against their catalogs at compile time.
const ROUTE_SUCCESSORS: Readonly<
  Partial<Record<RouteId, RouteSuccessorMetadata>>
> = {
  'auth.change_password': {
    kind: 'path',
    successorPath: '/v2/auth/change-password',
  },
  'auth.close_account': {
    kind: 'path',
    successorPath: '/v2/auth/close-account',
  },
  'auth.forgot_password': {
    kind: 'path',
    successorPath: '/v2/auth/forgot-password',
  },
  'auth.login': { kind: 'path', successorPath: '/v2/auth/login' },
  'auth.logout': { kind: 'path', successorPath: '/v2/auth/logout' },
  'auth.mfa.enrollment': {
    kind: 'path',
    successorPath: '/v2/auth/mfa/enrollment',
  },
  'auth.mfa.enrollment.confirm': {
    kind: 'path',
    successorPath: '/v2/auth/mfa/enrollment/confirm',
  },
  'auth.mfa.recovery_codes.regenerate': {
    kind: 'path',
    successorPath: '/v2/auth/mfa/recovery-codes/regenerate',
  },
  'auth.mfa.remove': { kind: 'path', successorPath: '/v2/auth/mfa' },
  'auth.mfa.status': { kind: 'path', successorPath: '/v2/auth/mfa' },
  'auth.refresh': { kind: 'path', successorPath: '/v2/auth/refresh' },
  'auth.register': { kind: 'path', successorPath: '/v2/auth/register' },
  'auth.resend_verification': {
    kind: 'path',
    successorPath: '/v2/auth/resend-verification',
  },
  'auth.reset_password': {
    kind: 'path',
    successorPath: '/v2/auth/reset-password',
  },
  'auth.user_access_tokens.revoke': {
    kind: 'path',
    successorPath: '/v2/auth/user-access-tokens/revoke',
  },
  'auth.verify_email': { kind: 'path', successorPath: '/v2/auth/verify-email' },
  'auth.web_sessions.create': {
    kind: 'path',
    successorPath: '/v2/auth/web-sessions',
  },
  'auth.web_sessions.exchange': {
    kind: 'path',
    successorPath: '/v2/auth/web-sessions/exchange',
  },
  'auth.web_sessions.logout': {
    kind: 'path',
    successorPath: '/v2/auth/web-sessions/logout',
  },
  'auth.web_sessions.verification': {
    kind: 'path',
    successorPath: '/v2/auth/web-sessions/verification',
  },
  'me.avatar.read': { kind: 'path', successorPath: '/v2/me/avatar' },
  'me.avatar.remove': { kind: 'path', successorPath: '/v2/me/avatar' },
  'me.avatar.uploads.complete': {
    kind: 'path',
    successorPath: '/v2/me/avatar/uploads/:assetId/complete',
  },
  'me.avatar.uploads.create': {
    kind: 'path',
    successorPath: '/v2/me/avatar/uploads',
  },
  'me.profile.read': { kind: 'path', successorPath: '/v2/me' },
  'me.legal-acceptances.create': {
    kind: 'path',
    successorPath: '/v2/me/legal-acceptances',
  },
  'organizations.apiKeys.create': {
    kind: 'path',
    successorPath: '/v2/organizations/:organizationId/api-keys',
  },
  'organizations.apiKeys.list': {
    kind: 'path',
    successorPath: '/v2/organizations/:organizationId/api-keys',
  },
  'organizations.apiKeys.revoke': {
    kind: 'path',
    successorPath: '/v2/organizations/:organizationId/api-keys/:apiKeyId',
  },
  'organizations.apiKeys.rotate': {
    kind: 'path',
    successorPath:
      '/v2/organizations/:organizationId/api-keys/:apiKeyId/rotate',
  },
  'organizations.auditEvents.list': {
    kind: 'path',
    successorPath: '/v2/organizations/:organizationId/audit-events',
  },
  'organizations.create': { kind: 'path', successorPath: '/v2/organizations' },
  'organizations.identityConfig.read': {
    kind: 'path',
    successorPath: '/v2/organizations/:organizationId/identity-config',
  },
  'organizations.identityConfig.set': {
    kind: 'path',
    successorPath: '/v2/organizations/:organizationId/identity-config',
  },
  'organizations.writingEmbedOrigins.add': {
    kind: 'path',
    successorPath: '/v2/organizations/:organizationId/writing-embed-origins',
  },
  'organizations.writingEmbedOrigins.list': {
    kind: 'path',
    successorPath: '/v2/organizations/:organizationId/writing-embed-origins',
  },
  'organizations.writingEmbedOrigins.remove': {
    kind: 'path',
    successorPath: '/v2/organizations/:organizationId/writing-embed-origins',
  },
  'organizations.invitations.accept': {
    kind: 'path',
    successorPath: '/v2/organizations/invitations/accept',
  },
  'organizations.invitations.create': {
    kind: 'path',
    successorPath: '/v2/organizations/:organizationId/invitations',
  },
  'organizations.invitations.list': {
    kind: 'path',
    successorPath: '/v2/organizations/:organizationId/invitations',
  },
  'organizations.invitations.revoke': {
    kind: 'path',
    successorPath:
      '/v2/organizations/:organizationId/invitations/:invitationId',
  },
  'organizations.me.members.list': {
    kind: 'path',
    successorPath: '/v2/organizations/me/members',
  },
  'organizations.members.change_role': {
    kind: 'path',
    successorPath: '/v2/organizations/:organizationId/members/:username',
  },
  'organizations.members.disable': {
    kind: 'path',
    successorPath: '/v2/organizations/:organizationId/members/:username',
  },
  'organizations.members.list': {
    kind: 'path',
    successorPath: '/v2/organizations/:organizationId/members',
  },
  'organizations.members.transfer': {
    kind: 'path',
    successorPath:
      '/v2/organizations/:organizationId/members/:username/transfer',
  },
  'organizations.rename': {
    kind: 'path',
    successorPath: '/v2/organizations/:organizationId',
  },
  'sandbox.assertions.mint': {
    kind: 'path',
    successorPath: '/v2/sandbox/assertions',
  },
  'sandbox.demo-key.trial': {
    kind: 'path',
    successorPath: '/v2/sandbox/demo/api-keys/trial',
  },
  'sandbox.demo-key.validate': {
    kind: 'path',
    successorPath: '/v2/sandbox/demo/api-keys/validate',
  },
  'speaking.audioUploads.complete': {
    kind: 'path',
    successorPath: '/v2/speaking/audio/uploads/:assetId/complete',
  },
  'speaking.audioUploads.create': {
    kind: 'path',
    successorPath: '/v2/speaking/audio/uploads',
  },
  'speaking.audioUploads.refresh': {
    kind: 'path',
    successorPath: '/v2/speaking/audio/uploads/:assetId/refresh',
  },
  'speaking.questions': {
    kind: 'path',
    successorPath: '/v2/ielts/speaking/questions',
  },
  'writing.chartUploads.complete': {
    kind: 'path',
    successorPath: '/v2/ielts/writing/task1/chart-uploads/:assetId/complete',
  },
  'writing.chartUploads.create': {
    kind: 'path',
    successorPath: '/v2/ielts/writing/task1/chart-uploads',
  },
  'writing.chartUploads.refresh': {
    kind: 'path',
    successorPath: '/v2/ielts/writing/task1/chart-uploads/:assetId/refresh',
  },
  'writing.task1.grade': {
    kind: 'operation',
    operationId: 'writing.v2.task1.grade',
    impact:
      'Migrate to the Writing v3 response contract described in ADR-0143.',
  },
  'writing.task2.grade': {
    kind: 'operation',
    operationId: 'writing.v2.task2.grade',
    impact:
      'Migrate to the Writing v3 response contract described in ADR-0143.',
  },
  'speaking.grading': {
    kind: 'operation',
    operationId: 'speaking.v2.question-grading',
    impact:
      'Send the same audio upload to `POST /v2/ielts/speaking/questions/grade`, which has a different response contract (ADR-0292).',
  },
  'speaking.grading-json': {
    kind: 'operation',
    operationId: null,
    impact:
      'Upload audio and use the v2 grading-job flow, which has a different request and response contract (ADR-0292).',
  },
};

const ROUTE_SUCCESSOR_BY_ID: ReadonlyMap<RouteId, RouteSuccessorMetadata> =
  new Map(
    [
      ...publicRouteEntries().map(([id]) => id),
      ...operationEntries().map(([id]) => id),
    ].flatMap((id) => {
      const successor = ROUTE_SUCCESSORS[id];
      return successor === undefined ? [] : [[id, successor] as const];
    }),
  );

/** Compatible successor path for a non-dispatch public route, when declared. */
export function successorPathForRoute(id: PublicRouteId): string | undefined {
  const successor = ROUTE_SUCCESSOR_BY_ID.get(id);
  return successor?.kind === 'path' ? successor.successorPath : undefined;
}

/** All paths served by one compatible public-route handler. */
export function compatibleRoutePaths(id: PublicRouteId): string[] {
  const route = PUBLIC_ROUTES[id];
  const successorPath = successorPathForRoute(id);
  return successorPath === undefined
    ? [route.path]
    : [route.path, successorPath];
}

/** Client impact for a retired route with an explicit retirement decision. */
export function clientImpactForRoute(id: RouteId): string | undefined {
  const successor = ROUTE_SUCCESSOR_BY_ID.get(id);
  return successor?.kind === 'operation' ? successor.impact : undefined;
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

  const successor = ROUTE_SUCCESSOR_BY_ID.get(id);
  const targetId =
    successor?.kind === 'operation' ? successor.operationId : undefined;
  // oxlint-disable-next-line typescript/no-unnecessary-condition -- operationId is OperationId | null, and the catalog lookup can miss a stale id
  if (targetId === undefined || targetId === null) return undefined;
  // oxlint-disable-next-line typescript/no-unnecessary-condition -- external route metadata can name an id the catalog no longer has
  if (OPERATION_CATALOG[targetId] === undefined) return undefined;
  const target = OPERATION_CATALOG[targetId];
  return documentationTarget(targetId, target.method, target.path);
}

/** Resolve the direct catalog location named by route-level sunset metadata. */
export function routeDocumentation(id: RouteId): RouteSuccessor | undefined {
  if (isPublicRouteId(id)) {
    const route = PUBLIC_ROUTES[id];
    return documentationTarget(id, route.method, route.path);
  }
  const operation = OPERATION_CATALOG[id];
  return documentationTarget(id, operation.method, operation.path);
}

export function successorLink(target: RouteSuccessor): string {
  return `<${target.docs}>; rel="successor-version"; title="${target.id}"`;
}

/** What a retired known route tells its caller (ADR-0250 decision 5). */
export function retiredRouteNotice(id: RouteId): {
  readonly message: string;
  readonly details: Readonly<Record<string, unknown>>;
  /** Present only when the route has a successor. */
  readonly link?: string;
} {
  const successor = routeSuccessor(id);
  const clientImpact = clientImpactForRoute(id);
  if (successor === undefined) {
    return {
      message: `API route ${id} is retired without a successor: ${clientImpact ?? 'See the published client impact.'}`,
      details: {
        route_id: id,
        successor: null,
        ...(clientImpact === undefined ? {} : { client_impact: clientImpact }),
      },
    };
  }
  return {
    message: `API route ${id} is retired; use ${successor.id}`,
    details: {
      route_id: id,
      successor: {
        id: successor.id,
        method: successor.method,
        path: successor.path,
        docs: successor.docs,
      },
    },
    link: successorLink(successor),
  };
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

const METERED_GET_PATHS = meteredGetPaths();

export function knownPublicRoute(
  method: string,
  url: string,
): CatalogRoute | undefined {
  const routeMethod = method === 'HEAD' ? 'GET' : method;
  const path = url.split('?')[0] ?? url;
  const major = publicApiMajorOf(path);
  return CATALOG_ROUTES.find(
    (route) =>
      route.method === routeMethod &&
      !(method === 'HEAD' && METERED_GET_PATHS.has(route.path)) &&
      (isPublicRouteId(route.id)
        ? compatibleRoutePaths(route.id)
        : [route.path]
      ).some(
        (template) =>
          publicApiMajorOf(template) === major &&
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
      'writing.v2.standalone-micro-exercises.create',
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
  if (family?.startsWith('speaking') === true) {
    return 'docs/integration-guide.md#moving-speaking-from-v1-to-v2';
  }
  if (family?.startsWith('writing') === true) {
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
