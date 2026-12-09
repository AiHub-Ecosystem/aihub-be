import { type PublicApiMajorDef } from '@/catalog/majors/public-api-majors';
import {
  OPERATION_CATALOG,
  type OperationDef,
} from '@/catalog/operations/operation-catalog';
import {
  OPERATION_IDS,
  isOperationId,
} from '@/catalog/operations/operation-id';
import {
  PUBLIC_ROUTES,
  isPublicRouteId,
  publicRouteEntries,
} from '@/catalog/public-routes';
import { isRecord } from '@/common/is-record';
import { toOpenApiPath } from '@/openapi/shared/openapi-path';
import { Type } from '@sinclair/typebox';
import { publicApiMajorV1 } from '../../../test/support/catalog/public-api-major-v1';
import {
  OPENAPI_METHODS,
  type OpenApiDocument,
  type OpenApiOperation,
  type OpenApiPathItem,
  SANDBOX_MINT_OPERATION_ID,
  SANDBOX_MINT_PATH,
  V1_OPERATION_IDS,
  V1_PUBLIC_ROUTES,
  build,
} from '../../../test/support/openapi/build-openapi-document.spec-support';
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

describe('buildOpenApiDocument', () => {
  it('describes an injected retrieval operation without a request body', () => {
    const retrieval = {
      openApi: { summary: 'speaking.v2.responses.get' },
      method: 'GET',
      path: '/v2/ielts/speaking/responses/{response_id}',
      requiredScope: 'speaking.grade',
      identityScope: 'user',
      execution: 'sync',
      idempotency: 'none',
      family: 'speaking',
      meteringMode: 'none',
      maxBodyBytes: 0,
      maxResponseBytes: 1024 * 1024,
      timeoutMs: 60_000,
      downstream: 'ai-speaking',
      downstreamPath: '/api/v2/speaking/responses/{response_id}',
      pathParamsSchema: Type.Object({ response_id: Type.String() }),
      responseContract: Type.Object({ result: Type.String() }),
    } satisfies OperationDef;

    const document = buildOpenApiDocument(
      {
        major: 2,
        contractVersion: '2.0.0-test',
        status: 'supported',
        releasedAt: '2026-11-01',
      } satisfies PublicApiMajorDef,
      {
        'speaking.v2.responses.get': retrieval,
      },
    );
    const paths =
      isRecord(document) && isRecord(document['paths'])
        ? document['paths']
        : {};
    const candidatePathItem = paths[retrieval.path];
    const pathItem = isRecord(candidatePathItem) ? candidatePathItem : {};
    const get = isRecord(pathItem['get']) ? pathItem['get'] : {};

    expect(get['parameters']).toContainEqual({
      name: 'response_id',
      in: 'path',
      required: true,
      schema: retrieval.pathParamsSchema.properties.response_id,
    });
    expect(get).not.toHaveProperty('requestBody');
  });

  it('declares OpenAPI 3.1', () => {
    expect(build().openapi).toBe('3.1.0');
  });

  it('derives success Cache-Control documentation from both catalogs', () => {
    const document = build();

    for (const route of Object.values(V1_PUBLIC_ROUTES)) {
      const method = route.method.toLowerCase() as keyof OpenApiPathItem;
      const operation = document.paths[toOpenApiPath(route.path)]?.[method];
      const statuses = [
        route.successStatus,
        ...(route.alternateSuccesses ?? []).map(({ status }) => status),
      ];
      const expected = route.cacheControl?.value
        ? { type: 'string', enum: [route.cacheControl.value] }
        : undefined;

      for (const status of statuses) {
        expect(
          operation?.responses[String(status)]?.headers?.['Cache-Control']
            ?.schema,
        ).toEqual(expected);
      }
    }

    for (const operationDef of V1_OPERATION_IDS.map(
      (operationId): OperationDef => OPERATION_CATALOG[operationId],
    )) {
      const operation =
        document.paths[toOpenApiPath(operationDef.path)]?.[
          operationDef.method.toLowerCase() as keyof OpenApiPathItem
        ];
      const expected = operationDef.cacheControl?.value
        ? { type: 'string', enum: [operationDef.cacheControl.value] }
        : undefined;

      expect(
        operation?.responses['200']?.headers?.['Cache-Control']?.schema,
      ).toEqual(expected);
    }
  });

  it('publishes the Production and Sandbox servers', () => {
    expect(build().servers).toEqual([
      {
        url: 'https://api.aihubproduction.com',
        description: 'Production API',
      },
      {
        url: 'https://sandbox.aihubproduction.com',
        description: 'Sandbox API for testing',
      },
    ]);
    expect(build().servers).not.toHaveLength(0);
  });

  it('publishes Organization ID syntax on every Organization path route', () => {
    const document = build();

    const organizationIdSchema = document.components.schemas['OrganizationId'];
    expect(organizationIdSchema).toMatchObject({
      type: 'string',
      pattern: '^org_[A-Za-z0-9][A-Za-z0-9_-]*$',
    });
    if (
      !isRecord(organizationIdSchema) ||
      typeof organizationIdSchema['description'] !== 'string'
    ) {
      throw new Error('OrganizationId schema has no description');
    }
    expect(organizationIdSchema['description']).toContain('Organization ID');

    for (const route of Object.values(V1_PUBLIC_ROUTES)) {
      if (route.organizationResolution !== 'path') continue;

      const method = route.method.toLowerCase() as keyof OpenApiPathItem;
      const operation = document.paths[toOpenApiPath(route.path)]?.[method];
      expect(operation?.parameters).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            name: 'organization_id',
            in: 'path',
            schema: { $ref: '#/components/schemas/OrganizationId' },
          }),
        ]),
      );
    }
  });

  it('has exactly one path entry per catalogued operation, so adding an operation without regenerating fails', () => {
    const doc = build();
    const postOperationIds = Object.values(doc.paths).flatMap((item) =>
      item.post === undefined ? [] : [item.post.operationId],
    );

    // The two registries partition the Public API Routes, so deciding which
    // document operation is which needs no hand-written list. A post operation
    // declared in neither registry is the drift this catches.
    const undeclared = postOperationIds.filter(
      (operationId) =>
        !isOperationId(operationId) && !isPublicRouteId(operationId),
    );
    const dispatchOperationIds = postOperationIds.filter((operationId) =>
      isOperationId(operationId),
    );

    expect(undeclared).toEqual([]);
    expect(dispatchOperationIds.sort()).toEqual([...V1_OPERATION_IDS].sort());
    expect(dispatchOperationIds).toHaveLength(V1_OPERATION_IDS.length);
  });

  it('documents every non-dispatch route from the registry, and nothing else off the catalog', () => {
    const doc = build();
    const dispatchPaths = new Set<string>(
      OPERATION_IDS.map((operationId) => OPERATION_CATALOG[operationId].path),
    );
    const declared = new Set(
      Object.values(V1_PUBLIC_ROUTES).map((route) => toOpenApiPath(route.path)),
    );

    expect(
      Object.keys(doc.paths)
        .filter((path) => !dispatchPaths.has(path))
        .sort(),
    ).toEqual([...declared].sort());
    expect(doc.paths[SANDBOX_MINT_PATH]?.post?.operationId).toBe(
      SANDBOX_MINT_OPERATION_ID,
    );
  });

  /**
   * `callerAuth` and the published `security` entry are declared in two places:
   * the registry, and the path item the builder renders. The auth, sandbox, and
   * Speaking-question path items derive `security` from the registry, so for
   * those eleven the comparison below re-states `routeSecurityOf` and proves
   * nothing. Its value is the eighteen organization path items, which still
   * hand-write `security: [{ BearerAuth: [] }]`; nothing else joins the two, so
   * changing an organization route's `callerAuth` would have published a
   * document still claiming BearerAuth.
   *
   * `security` must be present and explicit, not merely correct when present.
   * The document declares a root-level default of `[{ ApiKeyAuth: [] }]`, which
   * OpenAPI makes every operation inherit unless it declares its own. A
   * `callerAuth: 'none'` route whose explicit `security: []` went missing
   * would therefore publish as ApiKeyAuth while reading as unset here, so both
   * the missing route and the missing key fail this test.
   */
  /**
   * `x-identity-scope` used to be twenty hand-written literals in this builder.
   * The registry now records what the document publishes, and the builder
   * derives the extension from it.
   *
   * This test therefore does **not** prove the recorded value is the right one:
   * for the twenty-seven routes whose path item calls `routeIdentityScopeOf`,
   * changing the registry changes the document too, and the two agree by
   * construction. What it proves is that no path item has stopped calling the
   * helper — the one route that omits the extension on purpose
   * (`speaking.questions`, recorded as `null`) fails this test the moment it
   * starts publishing one. That is the drift mode worth catching; whether the
   * recorded values should change is a separate decision, and ADR-0059 leaves
   * it open.
   */
  /**
   * The rule the extension has to obey, asserted against the document rather
   * than against the registry: an operation publishes `x-identity-scope:
   * user` if and only if it publishes the `X-User-Identity` parameter.
   *
   * This is the check that would have caught the drift it now guards. The
   * eighteen Organization routes used to publish `user` while consuming no User
   * Identity at all, telling a generated client to send a header the route
   * rejects. Unlike the test above, nothing here re-states a registry value, so
   * it fails when the document and the header disagree — which is the whole
   * point of publishing the extension.
   */
  it('publishes x-identity-scope user only where it also publishes the User Identity parameter', () => {
    const doc = build();
    const violations: Record<string, string> = {};

    for (const [path, pathItem] of Object.entries(doc.paths)) {
      if (!isRecord(pathItem)) {
        continue;
      }

      for (const [method, operation] of Object.entries(pathItem)) {
        if (!OPENAPI_METHODS.has(method) || !isRecord(operation)) {
          continue;
        }

        const parameters = Array.isArray(operation['parameters'])
          ? operation['parameters']
          : [];
        const consumesUserIdentity = parameters.some(
          (parameter) =>
            isRecord(parameter) &&
            (parameter['$ref'] === '#/components/parameters/UserIdentity' ||
              parameter['$ref'] ===
                '#/components/parameters/OptionalUserIdentity'),
        );
        const claimsUser = operation['x-identity-scope'] === 'user';

        if (claimsUser !== consumesUserIdentity) {
          violations[`${method.toUpperCase()} ${path}`] =
            `claims=${claimsUser} consumes=${consumesUserIdentity}`;
        }
      }
    }

    expect(violations).toEqual({});
  });

  it('publishes the x-identity-scope value the registry records', () => {
    const doc = build();
    const mismatches: Record<string, unknown> = {};

    for (const [routeId, route] of Object.entries(V1_PUBLIC_ROUTES)) {
      const pathItem = doc.paths[toOpenApiPath(route.path)];
      const operation = pathItem?.[
        route.method.toLowerCase() as keyof OpenApiPathItem
      ] as (OpenApiOperation & Record<string, unknown>) | undefined;

      const published =
        operation === undefined
          ? 'missing-route'
          : (operation['x-identity-scope'] ?? null);

      if (published !== route.publishedIdentityScope) {
        mismatches[routeId] = {
          declared: route.publishedIdentityScope,
          published,
        };
      }
    }

    expect(mismatches).toEqual({});
  });

  /**
   * A `null` response schema means a bodyless success, and a non-null one means
   * the document publishes that schema as the success content. Neither may
   * mean "no contract module was written yet": that is how
   * `speaking.questions` spent its life, with its envelope inlined in this
   * builder and its shape restated as a TypeScript interface in a controller,
   * so the registry could not name the response it published.
   *
   * Checked here rather than in the catalog spec because the rule is about the
   * document: a 202 may or may not carry a body, so the status alone cannot
   * decide it, but whether the path item emitted `content` can.
   */
  it('publishes a success body exactly when the registry declares a response schema', () => {
    const doc = build();
    const mismatches: Record<string, string> = {};

    for (const [routeId, route] of Object.entries(V1_PUBLIC_ROUTES)) {
      const pathItem = doc.paths[toOpenApiPath(route.path)];
      const operation = pathItem?.[
        route.method.toLowerCase() as keyof OpenApiPathItem
      ] as
        | (OpenApiOperation & { responses?: Record<string, unknown> })
        | undefined;

      const success = operation?.responses?.[String(route.successStatus)] as
        | { content?: unknown }
        | undefined;
      const publishesBody = success?.content !== undefined;

      if (publishesBody !== (route.responseSchema !== null)) {
        mismatches[routeId] =
          `publishesBody=${publishesBody} declaresSchema=${route.responseSchema !== null}`;
      }
    }

    expect(mismatches).toEqual({});
  });
});
