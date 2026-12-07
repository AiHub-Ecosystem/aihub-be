import type { TSchema } from '@sinclair/typebox';

import { findPublicApiMajor } from '@/catalog/majors/public-api-majors';
import { PUBLIC_ROUTES, type PublicRouteDef } from '@/catalog/public-routes';
import { extendPublicResponseSchemas } from '@/openapi/schemas/openapi-response-schemas';
import { toOpenApiPath } from '@/openapi/shared/openapi-path';
import { publicApiMajorV1 } from '../../../test/support/catalog/public-api-major-v1';
import { answeredStatusesByRoute } from '../../../test/support/fixtures/route-handler-statuses';
import { buildOpenApiDocument } from './build-openapi-document';

interface PublishedResponse {
  readonly headers?: Record<string, unknown>;
  readonly content?: Record<string, { readonly schema: unknown }>;
}

interface PublishedOperation {
  readonly responses: Record<string, PublishedResponse>;
}

type PublishedPaths = Record<
  string,
  Record<string, PublishedOperation | undefined> | undefined
>;

const ROUTES = Object.entries(PUBLIC_ROUTES) as [string, PublicRouteDef][];

function publishedOperation(route: PublicRouteDef): PublishedOperation {
  const { paths } = buildOpenApiDocument(
    route.path.startsWith('/v2/') ? findPublicApiMajor(2) : publicApiMajorV1(),
  ) as {
    paths: PublishedPaths;
  };
  const operation =
    paths[toOpenApiPath(route.path)]?.[route.method.toLowerCase()];
  if (operation === undefined) {
    throw new Error(`${route.method} ${route.path} is not published`);
  }
  return operation;
}

/** A response schema as the document publishes it: open to added members. */
function publishedFormOf(schema: TSchema | null): unknown {
  if (schema === null) return undefined;
  const response = { content: { 'application/json': { schema } } };
  extendPublicResponseSchemas({
    paths: { '/': { post: { responses: { '200': response } } } },
    components: { responses: {} },
  });
  return response.content['application/json'].schema;
}

function cacheControlHeaderNames(route: PublicRouteDef): string[] {
  return route.cacheControl === undefined ? [] : ['Cache-Control'];
}

describe('conditional success statuses', () => {
  it.each(ROUTES)(
    '%s publishes exactly its declared success statuses',
    (_routeId, route) => {
      const published = Object.keys(publishedOperation(route).responses)
        .filter((status) => status.startsWith('2'))
        .sort();
      const declared = [
        route.successStatus,
        ...(route.alternateSuccesses ?? []).map(({ status }) => status),
      ]
        .map(String)
        .sort();

      expect(published).toEqual(declared);
    },
  );

  const ALTERNATES = ROUTES.flatMap(([routeId, route]) =>
    (route.alternateSuccesses ?? []).map(
      (alternate) => [routeId, alternate.status, route, alternate] as const,
    ),
  );

  // The new catalog gate proves no handler answers a status its route leaves
  // undeclared. This proves the other direction: every declared alternate is a
  // branch a handler really takes, not a document-only promise.
  it('publishes no alternate a handler never answers', async () => {
    const answered = await answeredStatusesByRoute();

    expect(
      ALTERNATES.filter(
        ([routeId, status]) =>
          !(answered.get(routeId)?.statuses ?? []).includes(status),
      ).map(([routeId, status]) => `${routeId} ${status}`),
    ).toEqual([]);
  });

  it.each(ALTERNATES)(
    '%s %s publishes its declared body and only the route Cache-Control header',
    (_routeId, status, route, alternate) => {
      const response = publishedOperation(route).responses[String(status)];

      expect(response?.content?.['application/json']?.schema).toEqual(
        publishedFormOf(alternate.responseSchema),
      );
      expect(Object.keys(response?.headers ?? {})).toEqual(
        cacheControlHeaderNames(route),
      );
    },
  );
});
