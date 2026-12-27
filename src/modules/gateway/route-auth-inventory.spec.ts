import {
  GUARDS_METADATA,
  INTERCEPTORS_METADATA,
} from '@nestjs/common/constants';

import { operationEntries } from '@/catalog/operations/operation-id';
import { publicRouteEntries } from '@/catalog/public-routes';
import { compatibleRoutePaths } from '@/catalog/route-compatibility';
import { METRICS_ROUTE_PATH } from '@/common/observability/metrics/metrics';
import {
  registeredControllers,
  servedHandlers,
} from '../../../test/support/fixtures/route-handler-statuses';
import {
  GRADED_REQUEST_GUARDS,
  GRADED_REQUEST_INTERCEPTORS,
  GRADED_REQUEST_OPERATIONS,
  REQUIRED_OPERATION_METADATA,
} from '../../../test/support/gateway/cross-module-identity';

const INFRASTRUCTURE_ROUTES = [
  {
    id: 'health.liveness',
    method: 'GET',
    path: '/health',
    reason: 'Static liveness probe.',
  },
  {
    id: 'health.readiness',
    method: 'GET',
    path: '/ready',
    reason: 'Host-local readiness probe rejects non-loopback peers.',
  },
  {
    id: 'openapi.latest',
    method: 'GET',
    path: '/openapi.json',
    reason: 'Bearer-authenticated API documentation.',
  },
  {
    id: 'openapi.versioned',
    method: 'GET',
    path: '/openapi/:document',
    reason: 'Bearer-authenticated versioned API documentation.',
  },
  {
    id: 'openapi.docs',
    method: 'GET',
    path: '/docs',
    reason: 'Bearer-authenticated API reference page.',
  },
  {
    id: 'writing.embed.entry',
    method: 'GET',
    path: '/embed/writing-micro/v1',
    reason: 'Public embed entry checks its allowlisted parent origin.',
  },
  {
    id: 'writing.embed.assets',
    method: 'GET',
    path: '/embed/writing-micro/v1/*',
    reason: 'Public static embed bundle assets.',
  },
  {
    id: 'writing.embed.session.exercise',
    method: 'GET',
    path: '/embed/writing-micro/v1/session/exercise',
    reason:
      'Iframe session route authenticated by WritingEmbedSessionGuard and RateLimitGuard.',
  },
  {
    id: 'writing.embed.session.attempts.create',
    method: 'POST',
    path: '/embed/writing-micro/v1/session/attempts',
    reason:
      'Iframe session route authenticated by WritingEmbedSessionGuard and RateLimitGuard.',
  },
  {
    id: 'writing.embed.session.grades.create',
    method: 'POST',
    path: '/embed/writing-micro/v1/session/grades',
    reason:
      'Iframe session route authenticated by WritingEmbedSessionGuard and admitted by GradedPipelineEngine.',
  },
  {
    id: 'writing.embed.session.questions.image',
    method: 'GET',
    path: '/embed/writing-micro/v1/session/questions/:question_no/image',
    reason:
      'Iframe session route authenticated and rate-limited (120 RPM per session) by WritingEmbedSessionGuard.',
  },
  {
    id: 'auth.resend-webhook',
    method: 'POST',
    path: '/internal/webhooks/resend',
    reason: 'Svix signature is checked by webhook processing.',
  },
  {
    id: 'metrics.scrape',
    method: 'GET',
    path: METRICS_ROUTE_PATH,
    reason: 'Prometheus scrape endpoint; edge proxy must keep it private.',
  },
] as const;

function shape(path: string): string {
  return path.replace(/\{([^}]+)\}/g, ':$1');
}

function metadata(target: object, key: string): unknown[] {
  const value: unknown = Reflect.getMetadata(key, target);
  return Array.isArray(value) ? value : [];
}

function routeClassification(
  route: string,
  declared: ReadonlySet<string>,
): string | undefined {
  return declared.has(route)
    ? undefined
    : `${route}: no PUBLIC_ROUTES, Operation Catalog, or infrastructure entry`;
}

describe('registered route authentication inventory', () => {
  it('classifies every registered Nest route and the raw Fastify metrics route', () => {
    const declared = new Set([
      ...publicRouteEntries().flatMap(([id, route]) =>
        compatibleRoutePaths(id).map(
          (path) => `${route.method} ${shape(path)}`,
        ),
      ),
      ...operationEntries().map(
        ([, operation]) => `${operation.method} ${shape(operation.path)}`,
      ),
      ...INFRASTRUCTURE_ROUTES.map(
        ({ method, path }) => `${method} ${shape(path)}`,
      ),
    ]);
    const served = [
      ...servedHandlers(registeredControllers()).keys(),
      `GET ${METRICS_ROUTE_PATH}`,
    ];
    const problems = served.flatMap((route) => {
      const error = routeClassification(route, declared);
      return error === undefined ? [] : [error];
    });
    for (const route of declared) {
      if (!served.includes(route))
        problems.push(`${route}: declared route is not registered`);
    }
    expect(new Set(served).size).toBe(served.length);
    expect(problems).toEqual([]);
    expect(INFRASTRUCTURE_ROUTES.every(({ reason }) => reason.length > 0)).toBe(
      true,
    );
  });

  it('checks discovered graded handlers against the complete shared chain', () => {
    const graded = new Set<string>();
    const problems: string[] = [];
    const gradedPaths = new Map(
      operationEntries()
        .filter(([id]) => GRADED_REQUEST_OPERATIONS.includes(id as never))
        .map(([id, operation]) => [
          `${operation.method} ${shape(operation.path)}`,
          id,
        ]),
    );
    for (const [route, entry] of servedHandlers(registeredControllers())) {
      const operation: unknown = Reflect.getMetadata(
        REQUIRED_OPERATION_METADATA,
        entry.handler,
      );
      if (
        typeof operation !== 'string' ||
        !GRADED_REQUEST_OPERATIONS.includes(operation as never) ||
        !gradedPaths.has(route)
      )
        continue;
      graded.add(operation);
      if (
        !GRADED_REQUEST_GUARDS.every((guard) =>
          metadata(entry.controller, GUARDS_METADATA).includes(guard),
        ) ||
        !GRADED_REQUEST_INTERCEPTORS.every((interceptor) =>
          metadata(entry.controller, INTERCEPTORS_METADATA).includes(
            interceptor,
          ),
        )
      ) {
        problems.push(
          `${operation} (${route}): missing graded-request guard/interceptor chain`,
        );
      }
    }
    expect([...graded].sort()).toEqual([...GRADED_REQUEST_OPERATIONS].sort());
    expect(problems).toEqual([]);
  });

  it('reports a new route with its method and path when no inventory classifies it', () => {
    expect(routeClassification('GET /unclassified', new Set())).toContain(
      'GET /unclassified',
    );
  });
});
