import { meteredGetPaths } from '@/catalog/operations/operation-catalog';
import { operationEntries } from '@/catalog/operations/operation-id';
import { compilePathTemplate } from '@/catalog/operations/path-template';
import {
  PUBLIC_ROUTE_TIERS,
  type RequestTier,
} from '@/catalog/operations/request-tiers';
import { publicRouteEntries } from '@/catalog/public-routes';
import { compatibleRoutePaths } from '@/catalog/route-compatibility';
import { isHealthProbe, pathnameOf } from '@/common/http/request-path';
import { METRICS_ROUTE_PATH } from '@/common/observability/metrics/metrics';

export type { RequestTier };

interface TieredRoute {
  readonly method: string;
  readonly path: string;
  readonly tier: RequestTier;
}

/**
 * Built once: every catalog operation dispatches to an AI Service, so every one
 * of them is `best-effort`. The non-dispatch registry decides the rest.
 */
const TIERED_ROUTES: readonly TieredRoute[] = Object.freeze([
  ...operationEntries().map(([, operation]) =>
    Object.freeze({
      method: operation.method,
      path: operation.path,
      tier: 'best-effort' as const,
    }),
  ),
  ...publicRouteEntries().flatMap(([routeId, route]) =>
    compatibleRoutePaths(routeId).map((path) =>
      Object.freeze({
        method: route.method,
        path,
        tier: PUBLIC_ROUTE_TIERS[routeId],
      }),
    ),
  ),
]);

const EXACT_TIERS: ReadonlyMap<string, RequestTier> = new Map(
  TIERED_ROUTES.filter((route) => !/[{}:]/.test(route.path)).map((route) => [
    `${route.method} ${route.path}`,
    route.tier,
  ]),
);

const TEMPLATED_TIERS: readonly {
  readonly method: string;
  readonly pattern: RegExp;
  readonly tier: RequestTier;
}[] = TIERED_ROUTES.filter((route) => /[{}:]/.test(route.path)).map(
  (route) => ({
    method: route.method,
    pattern: compilePathTemplate(route.path),
    tier: route.tier,
  }),
);

const METERED_GET_PATHS: ReadonlySet<string> = meteredGetPaths();
const METERED_GET_TEMPLATES: readonly RegExp[] = [...METERED_GET_PATHS]
  .filter((path) => /[{}:]/.test(path))
  .map(compilePathTemplate);

function isMeteredGetPath(path: string): boolean {
  return (
    METERED_GET_PATHS.has(path) ||
    METERED_GET_TEMPLATES.some((pattern) => pattern.test(path))
  );
}

/**
 * The tier of a request, from its method and path alone.
 *
 * Both are known before any header or byte of the body is read, which is what
 * lets the refusal land in `onRequest` and cost a table lookup. An unknown
 * path keeps its `404`: it dispatches nothing, so refusing it protects nothing
 * and would turn a caller's typo into an outage signal.
 */
export function requestTierOf(method: string, url: string): RequestTier {
  const path = pathnameOf(url);
  // A refused probe or scrape tells the balancer and Prometheus the whole
  // instance is dead, which is worse than the capacity it saves.
  if (isHealthProbe(url) || path === METRICS_ROUTE_PATH) return 'critical';

  // Fastify answers a `HEAD` from the registered `GET` handler, except for
  // model-metered `GET` operations, which refuse `HEAD` with `404` before
  // dispatch (ADR-0293) and must not be shed into `503`.
  if (method === 'HEAD' && isMeteredGetPath(path)) return 'critical';
  const routeMethod = method === 'HEAD' ? 'GET' : method;

  const exact = EXACT_TIERS.get(`${routeMethod} ${path}`);
  if (exact !== undefined) return exact;

  return (
    TEMPLATED_TIERS.find(
      (candidate) =>
        candidate.method === routeMethod && candidate.pattern.test(path),
    )?.tier ?? 'critical'
  );
}

/**
 * The tiers refused at each level. Only `best-effort` calls an AI Service, so
 * only it frees capacity when refused (ADR-0279). A caller refused at
 * authentication or billing cannot even learn to slow down.
 */
const SHED_TIERS_BY_LEVEL: readonly (readonly RequestTier[])[] = [
  [],
  ['best-effort'],
];

/** Whether a tier is refused at a shedding level. */
export function shedsAtLevel(tier: RequestTier, level: number): boolean {
  return (
    SHED_TIERS_BY_LEVEL[clampSheddingLevel(level)]?.includes(tier) ?? false
  );
}

/** A level clamped to the table above, for a value read from Redis or a peer. */
export function clampSheddingLevel(value: number): number {
  return Number.isFinite(value)
    ? Math.max(0, Math.min(SHED_TIERS_BY_LEVEL.length - 1, Math.floor(value)))
    : 0;
}
