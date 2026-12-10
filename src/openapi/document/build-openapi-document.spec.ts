import { OPERATION_CATALOG } from '@/catalog/operations/operation-catalog';
import { PUBLIC_ROUTES, publicRouteEntries } from '@/catalog/public-routes';
import { publicApiMajorV1 } from '../../../test/support/catalog/public-api-major-v1';
import { type OpenApiDocument } from '../../../test/support/openapi/build-openapi-document.spec-support';
import { buildOpenApiDocument } from './build-openapi-document';

describe('route successor contracts', () => {
  it.each([
    ['2027-06-30T00:00:00Z', '2028-01-01T00:00:00Z', 'route'],
    ['2028-01-01T00:00:00Z', '2027-06-30T00:00:00Z', 'major'],
  ])(
    'resolves route %s and major %s sunset consistently with headers',
    (routeDate, majorDate, successor) => {
      const route = PUBLIC_ROUTES['auth.login'];
      const publicRoutes = publicRouteEntries().map(([id, entry]) =>
        id === 'auth.login'
          ? ([
              id,
              {
                ...entry,
                sunset: {
                  deprecationAt: '2026-01-01T00:00:00Z',
                  sunsetAt: routeDate,
                  successorRouteId: 'writing.v2.task1.grade' as const,
                  rationale: 'Published migration notice.',
                },
              },
            ] as const)
          : ([id, entry] as const),
      );
      const document = buildOpenApiDocument(
        {
          ...publicApiMajorV1(),
          sunset: {
            deprecationAt: '2026-11-01T00:00:00Z',
            sunsetAt: majorDate,
            successor: 2,
          },
        },
        OPERATION_CATALOG,
        publicRoutes,
      ) as OpenApiDocument;
      expect(document.paths[route.path]).toHaveProperty('x-deprecated-sunset', {
        deprecationAt: '2026-01-01T00:00:00Z',
        sunsetAt: '2027-06-30T00:00:00Z',
        successorRouteId:
          successor === 'route' ? 'writing.v2.task1.grade' : 'auth.login',
        rationale: 'Published migration notice.',
      });
    },
  );

  it('publishes compatible successors and the v1 major lifecycle', () => {
    const v1 = buildOpenApiDocument(publicApiMajorV1()) as Record<
      string,
      unknown
    >;
    const v2 = buildOpenApiDocument() as OpenApiDocument;
    expect(v1['x-api-major-lifecycle']).toEqual({
      deprecationAt: '2026-11-01T00:00:00Z',
      sunsetAt: '2027-11-02T00:00:00Z',
      successorMajor: 2,
      successorDocs: '/docs?version=v2',
    });
    expect(buildOpenApiDocument()).not.toHaveProperty('x-api-major-lifecycle');
    expect(v2.paths['/v2/auth/login']?.post?.operationId).toBe('auth.login');
    expect(v2.paths['/v2/speaking/audio/uploads']?.post?.operationId).toBe(
      'speaking.audioUploads.create',
    );
    expect(
      v2.paths['/v2/ielts/writing/task1/chart-uploads']?.post?.operationId,
    ).toBe('writing.chartUploads.create');
    expect(v2.components.securitySchemes['DpopAuth']).toBeDefined();
  });
});
