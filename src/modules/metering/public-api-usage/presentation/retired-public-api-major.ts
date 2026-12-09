import {
  PUBLIC_API_MAJORS,
  type PublicApiMajorDef,
  findPublicApiMajor,
} from '@/catalog/majors/public-api-majors';
import {
  clientImpactForRoute,
  knownPublicRoute,
  routeSuccessor,
  successorLink,
} from '@/catalog/route-compatibility';
import { AppError } from '@/common/errors/app-error';

const MAJOR_PREFIX = /^\/v([1-9][0-9]*)(?:\/|$)/u;

export interface RetiredPublicApiMajor {
  readonly error: AppError;
  /** Present only when the retired route or major has a successor. */
  readonly link?: string;
}

/** Injection token for the lookup, so specs can stand in a retired major. */
export const RETIRED_PUBLIC_API_MAJOR_LOOKUP = Symbol(
  'RETIRED_PUBLIC_API_MAJOR_LOOKUP',
);

/**
 * The `410` a request under a retired Public API major gets (ADR-0127). The
 * release that retires a major removes its routes, so these requests reach
 * the not-found path before any guard runs; the URL decides, not a route.
 */
export function retiredPublicApiMajor(
  method: string,
  url: string,
  majors: readonly PublicApiMajorDef[] = PUBLIC_API_MAJORS,
): RetiredPublicApiMajor | undefined {
  const match = MAJOR_PREFIX.exec(url.split('?')[0] ?? url);
  const major =
    match?.[1] === undefined
      ? undefined
      : findPublicApiMajor(Number(match[1]), majors);
  if (major?.status !== 'retired') return undefined;

  const retired = `v${major.major}`;
  const known = knownPublicRoute(method, url);
  const successor = known === undefined ? undefined : routeSuccessor(known.id);
  const clientImpact =
    known === undefined ? undefined : clientImpactForRoute(known.id);
  const successorMajor = `v${major.sunset.successor}`;
  const successorDocs = `/docs?version=${successorMajor}`;
  const link =
    known === undefined
      ? `<${successorDocs}>; rel="successor-version"; title="${successorMajor}"`
      : successor === undefined
        ? undefined
        : successorLink(successor);
  const message =
    known === undefined
      ? `API version ${retired} is retired; use ${successorMajor}`
      : successor === undefined
        ? `API route ${known.id} is retired without a successor: ${clientImpact ?? 'See the published client impact.'}`
        : `API route ${known.id} is retired; use ${successor.id}`;
  const details =
    known === undefined
      ? {
          retired_major: retired,
          successor_major: successorMajor,
          successor_docs: successorDocs,
        }
      : {
          retired_major: retired,
          route_id: known.id,
          successor:
            successor === undefined
              ? null
              : {
                  id: successor.id,
                  method: successor.method,
                  path: successor.path,
                  docs: successor.docs,
                },
          ...(successor === undefined && clientImpact !== undefined
            ? { client_impact: clientImpact }
            : {}),
        };
  return {
    error: new AppError({
      code: 'API_VERSION_RETIRED',
      message,
      retryable: false,
      details,
    }),
    ...(link === undefined ? {} : { link }),
  };
}
