import {
  PUBLIC_API_MAJORS,
  type PublicApiMajorDef,
  findPublicApiMajor,
} from '@/catalog/majors/public-api-majors';
import {
  knownPublicRoute,
  retiredRouteNotice,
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
  const successorMajor = `v${major.sunset.successor}`;
  const successorDocs = `/docs?version=${successorMajor}`;
  const notice =
    known === undefined
      ? {
          message: `API version ${retired} is retired; use ${successorMajor}`,
          details: {
            successor_major: successorMajor,
            successor_docs: successorDocs,
          },
          link: `<${successorDocs}>; rel="successor-version"; title="${successorMajor}"`,
        }
      : retiredRouteNotice(known.id);
  return {
    error: new AppError({
      code: 'API_VERSION_RETIRED',
      message: notice.message,
      retryable: false,
      details: { retired_major: retired, ...notice.details },
    }),
    ...(notice.link === undefined ? {} : { link: notice.link }),
  };
}
