import {
  type PublicApiMajorDef,
  findPublicApiMajor,
} from '@/catalog/majors/public-api-majors';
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
  type PublicRouteDef,
  isPublicRouteId,
  publicRouteEntries,
} from '@/catalog/public-routes';
import { isRecord } from '@/common/is-record';
import { toOpenApiPath } from '@/openapi/shared/openapi-path';
import { Type } from '@sinclair/typebox';
import { publicApiMajorV1 } from '../../../test/support/catalog/public-api-major-v1';
import { buildOpenApiDocument } from './build-openapi-document';

interface OpenApiResponse {
  readonly headers?: Record<string, { readonly schema?: unknown }>;
}

interface OpenApiOperation {
  readonly operationId: string;
  readonly parameters: readonly Record<string, unknown>[];
  readonly requestBody?: {
    readonly required?: boolean;
    readonly content: Record<string, { readonly schema: unknown }>;
  };
  readonly responses: Record<string, OpenApiResponse | undefined>;
  readonly description?: string;
  readonly security?: readonly Record<string, readonly string[]>[];
  // Optional because the sandbox mint route carries no scope: it is not a
  // catalogued operation and has nothing to authorize against.
  readonly 'x-required-scope'?: string;
  readonly 'x-accepted-scopes'?: readonly string[];
  readonly 'x-identity-scope': string;
  readonly 'x-idempotency'?: string;
}

interface OpenApiPathItem {
  readonly get?: OpenApiOperation;
  readonly head?: OpenApiOperation;
  readonly put?: OpenApiOperation;
  readonly post?: OpenApiOperation;
  readonly patch?: OpenApiOperation;
  readonly delete?: OpenApiOperation;
}

interface OpenApiDocument {
  readonly openapi: string;
  readonly info: { readonly title: string; readonly version: string };
  readonly servers: readonly {
    readonly url: string;
    readonly description: string;
  }[];
  readonly security: readonly Record<string, readonly string[]>[];
  readonly components: {
    readonly securitySchemes: Record<string, unknown>;
    readonly parameters: Record<string, unknown>;
    readonly schemas: Record<string, unknown>;
    readonly responses: Record<string, unknown>;
  };
  readonly paths: Record<string, OpenApiPathItem>;
}

const OPENAPI_METHODS = new Set([
  'delete',
  'get',
  'head',
  'options',
  'patch',
  'post',
  'put',
  'trace',
]);

function requestProperty(
  operation: OpenApiOperation | undefined,
  property: string,
): Record<string, unknown> | undefined {
  const schema = operation?.requestBody?.content['application/json']?.schema;
  if (!isRecord(schema) || !isRecord(schema['properties'])) {
    return undefined;
  }
  const value = schema['properties'][property];
  return isRecord(value) ? value : undefined;
}

const SANDBOX_MINT_PATH = '/v1/sandbox/assertions';
const SPEAKING_QUESTIONS_PATH = '/v1/ielts/speaking/questions';
const SANDBOX_MINT_OPERATION_ID = 'sandbox.assertions.mint';
const ORGANIZATION_ITEM_PATH = '/v1/organizations/{organization_id}';
const ORGANIZATION_ROSTER_OPERATION_ID = 'organizations.me.members.list';
const ORGANIZATION_ROSTER_PATH = toOpenApiPath(
  PUBLIC_ROUTES[ORGANIZATION_ROSTER_OPERATION_ID].path,
);
const ORGANIZATION_MEMBERSHIP_LIST_PATH = toOpenApiPath(
  PUBLIC_ROUTES['organizations.members.list'].path,
);
const ORGANIZATION_MEMBERSHIP_LIST_OPERATION_ID = 'organizations.members.list';
const ORGANIZATION_INVITATION_PATH =
  '/v1/organizations/{organization_id}/invitations';
const ORGANIZATION_INVITATION_ITEM_PATH =
  '/v1/organizations/{organization_id}/invitations/{invitation_id}';
const ORGANIZATION_INVITATION_OPERATION_ID = 'organizations.invitations.create';
const ORGANIZATION_INVITATION_LIST_OPERATION_ID =
  'organizations.invitations.list';
const ORGANIZATION_INVITATION_REVOKE_OPERATION_ID =
  'organizations.invitations.revoke';
const ORGANIZATION_INVITATION_ACCEPT_PATH =
  '/v1/organizations/invitations/accept';
const ORGANIZATION_INVITATION_ACCEPT_OPERATION_ID =
  'organizations.invitations.accept';
const ORGANIZATION_MEMBER_PATH =
  '/v1/organizations/{organization_id}/members/{username}';
const ORGANIZATION_MEMBER_TRANSFER_PATH =
  '/v1/organizations/{organization_id}/members/{username}/transfer';
const ORGANIZATION_API_KEY_PATH =
  '/v1/organizations/{organization_id}/api-keys';
const ORGANIZATION_API_KEY_OPERATION_ID = 'organizations.apiKeys.create';
const ORGANIZATION_API_KEY_LIST_OPERATION_ID = 'organizations.apiKeys.list';
const ORGANIZATION_API_KEY_ITEM_PATH =
  '/v1/organizations/{organization_id}/api-keys/{api_key_id}';
const ORGANIZATION_API_KEY_REVOKE_OPERATION_ID = 'organizations.apiKeys.revoke';
const ORGANIZATION_API_KEY_ROTATE_PATH =
  '/v1/organizations/{organization_id}/api-keys/{api_key_id}/rotate';
const ORGANIZATION_IDENTITY_CONFIG_PATH =
  '/v1/organizations/{organization_id}/identity-config';
const ORGANIZATION_API_KEY_ROTATE_OPERATION_ID = 'organizations.apiKeys.rotate';
const ORGANIZATION_AUDIT_EVENT_PATH =
  '/v1/organizations/{organization_id}/audit-events';
const ORGANIZATION_AUDIT_EVENT_OPERATION_ID = 'organizations.auditEvents.list';
const ORGANIZATION_MEMBER_CHANGE_ROLE_OPERATION_ID =
  'organizations.members.change_role';
const ORGANIZATION_MEMBER_DISABLE_OPERATION_ID =
  'organizations.members.disable';
const ORGANIZATION_MEMBER_TRANSFER_OPERATION_ID =
  'organizations.members.transfer';

function build(): OpenApiDocument {
  return buildOpenApiDocument(publicApiMajorV1()) as OpenApiDocument;
}

// `build()` is the /v1 document, so the catalog-wide assertions below walk the
// operations that belong to it; the /v2 operations have their own test.
const V1_OPERATION_IDS = OPERATION_IDS.filter((operationId) =>
  OPERATION_CATALOG[operationId].path.startsWith('/v1/'),
);
const V2_OPERATION_IDS = OPERATION_IDS.filter((operationId) =>
  OPERATION_CATALOG[operationId].path.startsWith('/v2/'),
);
// The same split for the registry: a /v2 route is checked against the /v2 document.
const V1_PUBLIC_ROUTES = Object.fromEntries(
  Object.entries(PUBLIC_ROUTES).filter(([, route]) =>
    route.path.startsWith('/v1/'),
  ),
) as Record<string, PublicRouteDef>;
const V2_PUBLIC_ROUTES = Object.entries(PUBLIC_ROUTES).filter(([, route]) =>
  route.path.startsWith('/v2/'),
) as [string, PublicRouteDef][];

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

  it('publishes an explicit security scheme matching each route callerAuth', () => {
    const schemeFor: Record<string, string> = {
      bearer: 'BearerAuth',
      'api-key': 'ApiKeyAuth',
      'refresh-cookie': 'RefreshCookie',
      'bff-client-secret': 'BffClientSecret',
      'bff-api-key': 'ApiKeyAuth,BffClientSecret',
      'bff-dpop': 'BffClientSecret,DpopAuth',
      none: '',
    };

    const doc = build();
    const mismatches: Record<string, unknown> = {};

    for (const [routeId, route] of Object.entries(V1_PUBLIC_ROUTES)) {
      const pathItem = doc.paths[toOpenApiPath(route.path)];
      const operation = pathItem?.[
        route.method.toLowerCase() as keyof OpenApiPathItem
      ] as (OpenApiOperation & { security?: unknown }) | undefined;

      if (operation === undefined) {
        mismatches[routeId] = { reason: 'route is missing from the document' };
        continue;
      }
      if (operation.security === undefined) {
        mismatches[routeId] = {
          reason: 'inherits the root ApiKeyAuth default',
        };
        continue;
      }

      const published = operation.security as readonly Record<
        string,
        readonly string[]
      >[];
      const expected = schemeFor[route.callerAuth];
      const actual = published.flatMap((entry) => Object.keys(entry)).join(',');

      if (actual !== expected) {
        mismatches[routeId] = {
          callerAuth: route.callerAuth,
          published: actual,
        };
      }
    }

    expect(mismatches).toEqual({});
  });

  it('documents the bearer-authenticated invitation acceptance route', () => {
    const operation = build().paths[ORGANIZATION_INVITATION_ACCEPT_PATH]?.post;

    expect(operation?.operationId).toBe(
      ORGANIZATION_INVITATION_ACCEPT_OPERATION_ID,
    );
    expect(operation?.security).toEqual([{ BearerAuth: [] }]);
    expect(operation?.requestBody).toBeDefined();
    expect(operation?.responses['200']).toBeDefined();
    expect(operation?.responses['400']).toBeDefined();
    expect(operation?.responses['403']).toBeDefined();
    // The organization is an attribute of the redeemed invitation, so the
    // route takes no organization parameter at all.
    expect(operation?.parameters).toEqual([
      { $ref: '#/components/parameters/CorrelationId' },
    ]);
  });

  it('documents the bearer-authenticated organization invitation route', () => {
    const operation = build().paths[ORGANIZATION_INVITATION_PATH]?.post;

    expect(operation?.operationId).toBe(ORGANIZATION_INVITATION_OPERATION_ID);
    expect(operation?.security).toEqual([{ BearerAuth: [] }]);
    expect(operation?.requestBody).toBeDefined();
    expect(operation?.responses['201']).toBeDefined();
    expect(operation?.responses['403']).toBeDefined();
    expect(operation?.responses['409']).toBeDefined();
    expect(operation?.responses['429']).toBeDefined();
    // The 503 is the outbox backlog refusal, not a synchronous provider failure.
    expect(operation?.responses['503']).toBeDefined();
    expect(operation?.['x-idempotency']).toBe('optional');
    expect(operation?.parameters).toEqual([
      { $ref: '#/components/parameters/CorrelationId' },
      expect.objectContaining({
        name: 'Idempotency-Key',
        in: 'header',
        required: false,
      }),
      expect.objectContaining({
        name: 'organization_id',
        in: 'path',
        required: true,
      }),
    ]);
    expect(operation?.responses['201']).toHaveProperty(
      'headers.Idempotent-Replay',
    );
    // The raw Organization Invite Token belongs to the invited person.
    expect(JSON.stringify(operation?.responses['201'])).not.toContain('token');
  });

  it('documents bodyless bearer-authenticated invitation revocation', () => {
    const operation = build().paths[ORGANIZATION_INVITATION_ITEM_PATH]?.delete;

    expect(operation?.operationId).toBe(
      ORGANIZATION_INVITATION_REVOKE_OPERATION_ID,
    );
    expect(operation?.security).toEqual([{ BearerAuth: [] }]);
    expect(operation?.responses['204']).toBeDefined();
    expect(operation?.responses['401']).toBeDefined();
    expect(operation?.responses['403']).toBeDefined();
    expect(operation?.responses['404']).toBeDefined();
    expect(operation?.responses['500']).toBeDefined();
    expect(operation?.responses['204']).not.toHaveProperty('content');
    expect(operation?.parameters).toEqual([
      { $ref: '#/components/parameters/CorrelationId' },
      expect.objectContaining({
        name: 'organization_id',
        in: 'path',
        required: true,
      }),
      expect.objectContaining({
        name: 'invitation_id',
        in: 'path',
        required: true,
      }),
    ]);
  });

  it('documents the organization path parameter for the invitation route', () => {
    const operation = build().paths[ORGANIZATION_INVITATION_PATH]?.post;

    expect(operation?.parameters).toEqual([
      { $ref: '#/components/parameters/CorrelationId' },
      expect.objectContaining({
        name: 'Idempotency-Key',
        in: 'header',
        required: false,
      }),
      expect.objectContaining({
        name: 'organization_id',
        in: 'path',
        required: true,
      }),
    ]);
  });

  it('documents the bearer-authenticated open invitation listing route', () => {
    const operation = build().paths[ORGANIZATION_INVITATION_PATH]?.get;

    expect(operation?.operationId).toBe(
      ORGANIZATION_INVITATION_LIST_OPERATION_ID,
    );
    expect(operation?.security).toEqual([{ BearerAuth: [] }]);
    expect(operation?.parameters).toEqual([
      { $ref: '#/components/parameters/CorrelationId' },
      expect.objectContaining({
        name: 'organization_id',
        in: 'path',
        required: true,
      }),
      expect.objectContaining({
        name: 'limit',
        in: 'query',
        required: false,
      }),
      expect.objectContaining({
        name: 'cursor',
        in: 'query',
        required: false,
      }),
    ]);
    expect(operation?.requestBody).toBeUndefined();
    expect(operation?.responses['200']).toBeDefined();
    expect(operation?.responses['400']).toBeDefined();
    expect(operation?.responses['401']).toBeDefined();
    expect(operation?.responses['403']).toBeDefined();
    expect(operation?.responses['500']).toBeDefined();
    expect(JSON.stringify(operation?.responses['200'])).toContain(
      'next_cursor',
    );
    expect(JSON.stringify(operation?.responses['200'])).not.toContain(
      'token_hash',
    );
  });

  it('documents the bearer-authenticated organization roster route', () => {
    const operation = build().paths[ORGANIZATION_ROSTER_PATH]?.get;

    expect(operation?.operationId).toBe(ORGANIZATION_ROSTER_OPERATION_ID);
    expect(operation?.security).toEqual([{ BearerAuth: [] }]);
    expect(operation?.parameters).toEqual([
      { $ref: '#/components/parameters/CorrelationId' },
      expect.objectContaining({
        name: 'limit',
        in: 'query',
        required: false,
        schema: { type: 'integer', minimum: 1, maximum: 100, default: 100 },
      }),
      expect.objectContaining({
        name: 'cursor',
        in: 'query',
        required: false,
        schema: { type: 'string', minLength: 1 },
      }),
    ]);
    expect(operation?.requestBody).toBeUndefined();
    expect(operation?.responses['200']).toBeDefined();
    expect(operation?.responses['400']).toBeDefined();
    expect(JSON.stringify(operation?.responses['200'])).toContain(
      '"entitlements":{"type":"array","items":{"minLength":1,"type":"string"}}',
    );
    expect(JSON.stringify(operation?.responses['200'])).toContain(
      'next_cursor',
    );
    expect(JSON.stringify(operation?.responses['200'])).toContain(
      'member_count',
    );
    expect(JSON.stringify(operation?.responses['200'])).not.toContain('email');
  });

  it('documents the organization membership list contract and filter', () => {
    const operation = build().paths[ORGANIZATION_MEMBERSHIP_LIST_PATH]?.get;

    expect(operation?.operationId).toBe(
      ORGANIZATION_MEMBERSHIP_LIST_OPERATION_ID,
    );
    expect(operation?.security).toEqual([{ BearerAuth: [] }]);
    expect(operation?.parameters).toEqual([
      { $ref: '#/components/parameters/CorrelationId' },
      expect.objectContaining({
        name: 'organization_id',
        in: 'path',
        required: true,
      }),
      expect.objectContaining({
        name: 'status',
        in: 'query',
        required: false,
        schema: {
          type: 'string',
          enum: ['active', 'disabled'],
          default: 'active',
        },
      }),
      expect.objectContaining({
        name: 'limit',
        in: 'query',
        required: false,
        schema: {
          type: 'integer',
          minimum: 1,
          maximum: 500,
          default: 100,
        },
      }),
      expect.objectContaining({
        name: 'cursor',
        in: 'query',
        required: false,
        schema: {
          type: 'string',
          minLength: 1,
        },
      }),
    ]);
    expect(operation?.responses['200']).toBeDefined();
    expect(operation?.responses['400']).toBeDefined();
    expect(operation?.responses['403']).toBeDefined();
    expect(JSON.stringify(operation?.responses['200'])).toContain('username');
    expect(JSON.stringify(operation?.responses['200'])).not.toContain('email');
    expect(JSON.stringify(operation?.responses['200'])).not.toContain(
      'user_account_id',
    );
  });

  it('documents the owner-only identity configuration save contract and errors', () => {
    const operation = build().paths[ORGANIZATION_IDENTITY_CONFIG_PATH]?.put;

    expect(operation?.operationId).toBe('organizations.identityConfig.set');
    expect(operation?.security).toEqual([{ BearerAuth: [] }]);
    expect(operation?.requestBody?.required).toBe(true);
    expect(operation?.responses['200']).toBeDefined();
    expect(operation?.responses['400']).toBeDefined();
    expect(operation?.responses['403']).toBeDefined();
    expect(operation?.responses['409']).toBeDefined();
    expect(operation?.responses['503']).toBeDefined();
    expect(JSON.stringify(operation?.requestBody)).toContain('jwks_url');
    expect(JSON.stringify(operation?.requestBody)).toContain(
      'public_keys_jwks',
    );
  });

  it('documents the bearer-authenticated API key creation route as uncacheable', () => {
    const operation = build().paths[ORGANIZATION_API_KEY_PATH]?.post;

    expect(operation?.operationId).toBe(ORGANIZATION_API_KEY_OPERATION_ID);
    expect(operation?.security).toEqual([{ BearerAuth: [] }]);
    expect(operation?.requestBody?.required).toBe(true);
    // The response carries a credential disclosed exactly once, so the
    // published contract has to say no cache may keep a copy of it.
    expect(
      operation?.responses['201']?.headers?.['Cache-Control']?.schema,
    ).toEqual({ type: 'string', enum: ['no-store'] });
    expect(operation?.responses['403']).toBeDefined();
  });

  it('documents the bearer-authenticated API key listing route without a cache header', () => {
    const operation = build().paths[ORGANIZATION_API_KEY_PATH]?.get;

    expect(operation?.operationId).toBe(ORGANIZATION_API_KEY_LIST_OPERATION_ID);
    expect(operation?.security).toEqual([{ BearerAuth: [] }]);
    expect(operation?.requestBody).toBeUndefined();
    // Unlike creation, this response carries no credential, so it declares no
    // no-store header.
    expect(operation?.responses['200']?.headers).toBeUndefined();
    expect(operation?.responses['403']).toBeDefined();
    expect(JSON.stringify(operation?.responses['200'])).not.toContain(
      'api_key"',
    );
  });

  it('documents the audit trail read, the first route here to carry query parameters', () => {
    const operation = build().paths[ORGANIZATION_AUDIT_EVENT_PATH]?.get;
    const parameters = operation?.parameters ?? [];
    const named = (name: string) =>
      parameters.find((parameter) => parameter?.['name'] === name);

    expect(operation?.operationId).toBe(ORGANIZATION_AUDIT_EVENT_OPERATION_ID);
    expect(operation?.security).toEqual([{ BearerAuth: [] }]);
    expect(operation?.requestBody).toBeUndefined();

    // The server reads a repeated key, so a client that comma-joined these
    // would send something no parameter here accepts.
    expect(named('action')?.['explode']).toBe(true);
    expect(named('action')?.['style']).toBe('form');
    const actionSchema = named('action')?.['schema'];
    expect(actionSchema).toMatchObject({ type: 'array' });
    if (
      !isRecord(actionSchema) ||
      !isRecord(actionSchema['items']) ||
      !Array.isArray(actionSchema['items']['enum'])
    ) {
      throw new Error('audit action schema has no enum');
    }
    expect(actionSchema['items']['enum']).toContain('api_key.revoked');
    expect(named('outcome')?.['schema']).toEqual({
      type: 'string',
      enum: ['applied', 'denied'],
    });
    expect(named('limit')?.['schema']).toEqual({
      type: 'integer',
      minimum: 1,
      maximum: 200,
      default: 50,
    });
    for (const name of ['from', 'to', 'cursor']) {
      expect(named(name)?.['in']).toBe('query');
    }

    // A rejected cursor, window, action, or page size is a client error, so
    // this is the only organization read that documents a 400.
    expect(operation?.responses['400']).toBeDefined();
    expect(operation?.responses['403']).toBeDefined();
  });

  it('documents the bearer-authenticated API key rotation route as uncacheable', () => {
    const operation = build().paths[ORGANIZATION_API_KEY_ROTATE_PATH]?.post;

    expect(operation?.operationId).toBe(
      ORGANIZATION_API_KEY_ROTATE_OPERATION_ID,
    );
    expect(operation?.security).toEqual([{ BearerAuth: [] }]);
    // Rotation takes no body: what it does is fixed by the route.
    expect(operation?.requestBody).toBeUndefined();
    expect(
      operation?.responses['200']?.headers?.['Cache-Control']?.schema,
    ).toEqual({ type: 'string', enum: ['no-store'] });
    // An unknown key and another tenant's key share this status on purpose.
    expect(operation?.responses['404']).toBeDefined();
    expect(operation?.responses['403']).toBeDefined();
  });

  it('documents the bearer-authenticated API key revocation route', () => {
    const operation = build().paths[ORGANIZATION_API_KEY_ITEM_PATH]?.delete;

    expect(operation?.operationId).toBe(
      ORGANIZATION_API_KEY_REVOKE_OPERATION_ID,
    );
    expect(operation?.security).toEqual([{ BearerAuth: [] }]);
    expect(operation?.requestBody).toBeUndefined();
    // No credential in the body, so no no-store, unlike creation and rotation.
    expect(operation?.responses['200']?.headers).toBeUndefined();
    expect(operation?.responses['404']).toBeDefined();
    expect(JSON.stringify(operation?.responses['200'])).not.toContain(
      'api_key"',
    );
  });

  it('documents the owner-only rename route as a name-only PATCH', () => {
    const rename = build().paths[ORGANIZATION_ITEM_PATH]?.patch;

    expect(rename?.operationId).toBe('organizations.rename');
    expect(rename?.security).toEqual([{ BearerAuth: [] }]);
    expect(rename?.requestBody?.required).toBe(true);
    expect(rename?.responses['200']).toBeDefined();
    expect(rename?.responses['403']).toBeDefined();
    const body = JSON.stringify(rename?.requestBody);
    expect(body).toContain('"additionalProperties":false');
    expect(body).not.toContain('quota');
    expect(JSON.stringify(rename)).not.toContain('Idempotency-Key');
  });

  it('documents the bearer-authenticated member mutation routes', () => {
    const member = build().paths[ORGANIZATION_MEMBER_PATH];
    const transfer = build().paths[ORGANIZATION_MEMBER_TRANSFER_PATH]?.post;

    expect(member?.patch?.operationId).toBe(
      ORGANIZATION_MEMBER_CHANGE_ROLE_OPERATION_ID,
    );
    expect(member?.delete?.operationId).toBe(
      ORGANIZATION_MEMBER_DISABLE_OPERATION_ID,
    );
    expect(transfer?.operationId).toBe(
      ORGANIZATION_MEMBER_TRANSFER_OPERATION_ID,
    );
    expect(member?.patch?.security).toEqual([{ BearerAuth: [] }]);
    expect(member?.delete?.security).toEqual([{ BearerAuth: [] }]);
    expect(transfer?.security).toEqual([{ BearerAuth: [] }]);
    expect(member?.patch?.requestBody?.required).toBe(true);
    expect(member?.delete?.requestBody).toBeUndefined();
    expect(transfer?.requestBody).toBeUndefined();
    expect(member?.patch?.responses['200']).toBeDefined();
    expect(member?.delete?.responses['400']).toBeDefined();
    expect(member?.delete?.responses['409']).toBeDefined();
    expect(transfer?.responses['409']).toBeDefined();
    expect(JSON.stringify(member?.patch?.requestBody)).toContain('admin');
    expect(JSON.stringify(member?.patch?.requestBody)).not.toContain('owner');
  });

  it('documents Verification Sign-in on verify-email and the optional Signup Browser Binding', () => {
    const doc = build();
    const verify = doc.paths['/v1/auth/verify-email']?.post;

    expect(Object.keys(verify?.responses ?? {})).toEqual(
      expect.arrayContaining(['200', '204']),
    );
    expect(JSON.stringify(verify?.responses?.['200'])).toContain('Set-Cookie');
    for (const path of [
      '/v1/auth/register',
      '/v1/auth/resend-verification',
      '/v1/auth/verify-email',
    ]) {
      expect(
        requestProperty(doc.paths[path]?.post, 'browser_binding'),
      ).toMatchObject({ type: 'string', pattern: '^[A-Za-z0-9_-]{43}$' });
    }
  });

  it('documents local auth as unauthenticated and keeps token/password fields out of responses', () => {
    const doc = build();
    const register = doc.paths['/v1/auth/register']?.post;
    const login = doc.paths['/v1/auth/login']?.post;
    const verify = doc.paths['/v1/auth/verify-email']?.post;
    const resend = doc.paths['/v1/auth/resend-verification']?.post;
    const forgot = doc.paths['/v1/auth/forgot-password']?.post;
    const reset = doc.paths['/v1/auth/reset-password']?.post;
    const refresh = doc.paths['/v1/auth/refresh']?.post;
    const logout = doc.paths['/v1/auth/logout']?.post;

    for (const operation of [register, login, reset]) {
      const password = requestProperty(operation, 'password');
      expect(password).toMatchObject({
        type: 'string',
        minLength: 12,
        maxLength: 128,
        description: '12–128 Unicode code points; no normalization.',
      });
      expect(password?.['format']).toBeUndefined();
    }

    expect(login?.responses['409']).toBeUndefined();
    expect(verify?.responses['409']).toBeUndefined();
    expect(resend?.responses['409']).toBeUndefined();
    expect(forgot?.responses['409']).toBeUndefined();
    expect(reset?.responses['409']).toBeUndefined();
    expect(refresh?.responses['409']).toBeUndefined();
    expect(logout?.responses['409']).toBeUndefined();
    expect(register?.security).toEqual([]);
    expect(login?.security).toEqual([]);
    expect(login?.responses['200']).toBeDefined();
    expect(JSON.stringify(login?.responses['200'])).toContain('no-store');
    expect(JSON.stringify(login?.responses['200'])).not.toContain('password');
    expect(register?.responses['201']).toBeDefined();
    expect(verify?.responses['204']).toBeDefined();
    expect(JSON.stringify(verify?.responses['204'])).toContain(
      'same unexpired token that activated',
    );
    expect(resend?.responses['202']).toBeDefined();
    expect(forgot?.security).toEqual([]);
    expect(forgot?.responses['202']).toBeDefined();
    expect(JSON.stringify(forgot?.responses['202'])).toContain('message');
    expect(reset?.security).toEqual([]);
    expect(reset?.responses['204']).toBeDefined();
    expect(JSON.stringify(reset?.responses['204'])).toContain('no-store');
    expect(JSON.stringify(reset?.responses['204'])).toContain('Set-Cookie');
    expect(refresh?.security).toEqual([{ RefreshCookie: [] }]);
    expect(refresh?.requestBody?.required).toBe(false);
    expect(refresh?.responses['200']).toBeDefined();
    expect(JSON.stringify(refresh?.responses['200'])).toContain('Set-Cookie');
    expect(JSON.stringify(refresh?.responses['401'])).toContain(
      'AUTH_REFRESH_TOKEN_INVALID',
    );
    expect(JSON.stringify(refresh?.responses['401'])).not.toContain(
      'AUTH_CREDENTIALS_INVALID',
    );
    expect(logout?.security).toEqual([{ RefreshCookie: [] }]);
    expect(logout?.requestBody?.required).toBe(false);
    expect(logout?.responses['204']).toBeDefined();
    expect(JSON.stringify(register?.responses['201'])).not.toContain(
      'password',
    );
    expect(JSON.stringify(register?.responses['201'])).not.toContain('token');
  });

  // One refusal for the whole authentication surface, so the header is documented
  // on every authentication 429 rather than on the routes that happened to set the
  // flag first. A hardcoded list of those routes is what let the other eight drift.
  it('documents the Retry-After header on every authentication lockout', () => {
    const doc = build();
    const authenticationRoutes: string[] = [];
    const authenticationRefs: unknown[] = [];
    const otherRefs: unknown[] = [];
    for (const [path, operations] of Object.entries(doc.paths)) {
      for (const [method, operation] of Object.entries(operations)) {
        const lockout = (
          operation as { responses?: Record<string, { $ref?: unknown }> }
        ).responses?.['429'];
        if (lockout === undefined || method === 'head') {
          continue;
        }
        if (path.startsWith('/v1/auth')) {
          authenticationRoutes.push(`${method} ${path}`);
          authenticationRefs.push(lockout.$ref);
        } else {
          otherRefs.push(lockout.$ref);
        }
      }
    }

    expect(authenticationRefs.length).toBeGreaterThan(0);
    expect(authenticationRefs).toEqual(
      authenticationRoutes.map(() => '#/components/responses/AuthRateLimited'),
    );
    expect(otherRefs).not.toContain('#/components/responses/AuthRateLimited');
    const mfaHeadLockout = doc.paths['/v1/auth/mfa']?.head?.responses['429'];
    expect(mfaHeadLockout).toHaveProperty('headers.Retry-After');
    expect(mfaHeadLockout).not.toHaveProperty('content');
    // The routes that answered with a header before this rule existed, kept so a
    // future registry edit that drops one of them is visible here.
    expect(authenticationRoutes).toEqual(
      expect.arrayContaining([
        'post /v1/auth/login',
        'post /v1/auth/web-sessions',
        'post /v1/auth/mfa/enrollment',
        'post /v1/auth/mfa/enrollment/confirm',
        'delete /v1/auth/mfa',
        'get /v1/auth/mfa',
        'post /v1/auth/mfa/recovery-codes/regenerate',
        'post /v1/auth/register',
        'post /v1/auth/forgot-password',
        'post /v1/auth/reset-password',
      ]),
    );
    expect(doc.components.responses['AuthRateLimited']).toMatchObject({
      headers: {
        'Retry-After': {
          schema: { type: 'string', pattern: '^[0-9]+$' },
        },
      },
    });
  });

  it('documents unreadable-seed failures only on routes that can read a seed', () => {
    const doc = build();
    const seedReadingRoutes = [
      doc.paths['/v1/auth/login']?.post,
      doc.paths['/v1/auth/web-sessions']?.post,
      doc.paths['/v1/auth/mfa/enrollment/confirm']?.post,
      doc.paths['/v1/auth/mfa']?.delete,
      doc.paths['/v1/auth/mfa/recovery-codes/regenerate']?.post,
      doc.paths['/v1/auth/close-account']?.post,
    ];
    for (const route of seedReadingRoutes) {
      expect(JSON.stringify(route?.responses['503'])).toContain(
        'AUTH_MFA_UNAVAILABLE',
      );
      expect(JSON.stringify(route?.responses['503'])).toContain(
        'AUTH_ARGON2_CAPACITY',
      );
    }
    expect(JSON.stringify(doc.components.responses['Error503'])).not.toContain(
      'AUTH_MFA_UNAVAILABLE',
    );
    expect(doc.paths['/v1/auth/register']?.post?.responses['503']).toEqual({
      $ref: '#/components/responses/Error503',
    });
  });

  it('documents Argon2 capacity refusals on every password hashing route', () => {
    const doc = build();
    const routes = [
      doc.paths['/v1/auth/register']?.post,
      doc.paths['/v1/auth/login']?.post,
      doc.paths['/v1/auth/web-sessions']?.post,
      doc.paths['/v1/auth/mfa/enrollment']?.post,
      doc.paths['/v1/auth/mfa']?.delete,
      doc.paths['/v1/auth/mfa/recovery-codes/regenerate']?.post,
      doc.paths['/v1/auth/reset-password']?.post,
    ];

    expect(routes.every((route) => route?.responses['503'] !== undefined)).toBe(
      true,
    );
    const serviceUnavailable = JSON.stringify(
      doc.components.responses['Error503'],
    );
    expect(serviceUnavailable).toContain('AUTH_ARGON2_CAPACITY');
    expect(serviceUnavailable).toContain('Retry-After');
  });

  // Every refusal that carries retry_after_ms also sends Retry-After (#403), so
  // a 429 outside authentication documents the header too.
  it('documents the retry header on a non-authentication lockout', () => {
    const doc = build();
    const operation =
      doc.paths['/v1/organizations/{organization_id}/invitations']?.post;

    expect(operation?.responses['429']).toEqual({
      $ref: '#/components/responses/Error429',
    });
    expect(JSON.stringify(doc.components.responses['Error429'])).toContain(
      'Retry-After',
    );
  });

  it('documents the per-address retry header on all five IELTS content routes', () => {
    const major = findPublicApiMajor(2);
    expect(major).toBeDefined();
    const doc = buildOpenApiDocument(major) as OpenApiDocument;
    const contentRoutes = [
      doc.paths['/v2/ielts/writing/task1/templates']?.get,
      doc.paths['/v2/ielts/writing/task2/templates']?.get,
      doc.paths['/v2/ielts/speaking/library']?.get,
      doc.paths['/v2/ielts/listening/tests']?.get,
      doc.paths['/v2/ielts/reading/tests']?.get,
    ];

    expect(contentRoutes.map((route) => route?.responses['429'])).toEqual(
      contentRoutes.map(() => ({
        $ref: '#/components/responses/ClientAddressRateLimited',
      })),
    );
    expect(doc.components.responses['ClientAddressRateLimited']).toMatchObject({
      headers: {
        'Retry-After': {
          schema: { type: 'string', pattern: '^[0-9]+$' },
        },
      },
      content: {
        'application/json': {
          schema: {
            properties: {
              error: {
                properties: { code: { 'x-extensible-enum': ['RATE_LIMITED'] } },
              },
            },
          },
        },
      },
    });
  });

  it('publishes only verification-specific Web Session failures', () => {
    const responses =
      build().paths['/v1/auth/web-sessions/verification']?.post?.responses;
    const unauthorized = JSON.stringify(responses?.['401']);
    expect(unauthorized).toContain('UNAUTHORIZED');
    expect(unauthorized).not.toContain('AUTH_CREDENTIALS_INVALID');
    expect(unauthorized).not.toContain('password');
    expect(JSON.stringify(responses?.['400'])).toContain(
      'AUTH_VERIFICATION_TOKEN_INVALID',
    );
  });

  it('keeps the v2-only content rate-limit response out of the v1 document', () => {
    expect(
      build().components.responses['ClientAddressRateLimited'],
    ).toBeUndefined();
  });

  it('labels the Web Session route as server-to-server for the Customer Web BFF', () => {
    const doc = build();
    const operation = doc.paths['/v1/auth/web-sessions']?.post;
    const scheme = doc.components.securitySchemes?.['BffClientSecret'] as
      | Record<string, unknown>
      | undefined;

    expect(operation?.operationId).toBe('auth.web_sessions.create');
    expect(operation?.security).toEqual([{ BffClientSecret: [] }]);
    expect(operation?.responses['201']).toBeDefined();
    expect(JSON.stringify(operation?.responses['201'])).toContain('no-store');
    // One generic 401: a wrong client secret and a wrong password answer alike.
    expect(JSON.stringify(operation?.responses['401'])).toContain(
      'AUTH_CREDENTIALS_INVALID',
    );
    expect(JSON.stringify(operation?.responses['401'])).toContain(
      'UNAUTHORIZED',
    );
    expect(scheme).toMatchObject({
      type: 'apiKey',
      in: 'header',
      name: 'X-AIHUB-Client-Secret',
    });
    expect(scheme?.['description']).toContain('Server-to-server only');
    expect(scheme?.['description']).toContain('Customer Web BFF');
  });

  it('documents Verification Sign-in as the same server-to-server group', () => {
    const operation = build().paths['/v1/auth/web-sessions/verification']?.post;

    expect(operation?.operationId).toBe('auth.web_sessions.verification');
    expect(operation?.security).toEqual([{ BffClientSecret: [] }]);
    expect(operation?.description).toContain('Server-to-server only');
    expect(operation?.description).toContain('Customer Web BFF');
    // 204 is the verify-only answer, not an error.
    expect(operation?.responses['204']).toBeDefined();
    expect(operation?.responses['201']).toBeDefined();
    expect(JSON.stringify(operation?.responses['201'])).toContain('no-store');
    const request = JSON.stringify(operation?.requestBody);
    expect(request).toContain('browser_binding');
    // ADR-0123: the registration password is optional, and it is compared with
    // the stored one, so the request publishes no password policy to re-state.
    const requestBody = operation?.requestBody as {
      content: {
        'application/json': {
          schema: { properties: Record<string, Record<string, unknown>> };
        };
      };
    };
    const properties =
      requestBody.content['application/json'].schema.properties;
    expect(properties['password']).toBeDefined();
    expect(properties['password']).not.toHaveProperty('format');
    expect(JSON.stringify(operation?.responses['400'])).toContain(
      'AUTH_VERIFICATION_PASSWORD_INVALID',
    );
  });

  it('documents the exchange as the same server-to-server group', () => {
    const doc = build();
    const operation = doc.paths['/v1/auth/web-sessions/exchange']?.post;

    expect(operation?.operationId).toBe('auth.web_sessions.exchange');
    expect(operation?.security).toEqual([{ BffClientSecret: [] }]);
    expect(operation?.description).toContain('Server-to-server only');
    expect(operation?.description).toContain('Customer Web BFF');
    // Same envelope as login, and the BFF is told it may cache the JWT: that is
    // the whole reason the route can be stateless.
    const success = JSON.stringify(operation?.responses['200']);
    expect(success).toContain('access_token');
    expect(success).toContain('no-store');
    expect(operation?.description).toContain('cache one in process');
    // The published contract states the sliding renewal, so a BFF can reason
    // about when it is asked to sign in again.
    expect(operation?.description).toContain('30 days forward');
    // One generic code for every unusable session, plus the client secret one.
    const refused = JSON.stringify(operation?.responses['401']);
    expect(refused).toContain('AUTH_WEB_SESSION_INVALID');
    expect(refused).toContain('UNAUTHORIZED');
    expect(refused).not.toContain('AUTH_REFRESH_TOKEN_INVALID');
    // The token is a body field, and nothing publishes a way to pass it in a
    // cookie or a header.
    expect(JSON.stringify(operation?.requestBody)).toContain(
      'web_session_token',
    );
    expect(JSON.stringify(operation)).not.toContain('Set-Cookie');
  });

  it('documents logout as the same server-to-server group, with no body and no session failure', () => {
    const operation = build().paths['/v1/auth/web-sessions/logout']?.post;

    expect(operation?.operationId).toBe('auth.web_sessions.logout');
    expect(operation?.security).toEqual([{ BffClientSecret: [] }]);
    expect(operation?.description).toContain('Server-to-server only');
    expect(operation?.description).toContain('Customer Web BFF');
    // One bodyless answer for every case, which is the reason a generated client
    // needs no error handling here beyond the two failures it can meet.
    const noContent = operation?.responses['204'] as
      | Record<string, unknown>
      | undefined;
    expect(noContent).toBeDefined();
    expect(noContent?.['content']).toBeUndefined();
    expect(JSON.stringify(operation?.responses['204'])).toContain('no-store');
    const refused = JSON.stringify(operation?.responses['401']);
    expect(refused).toContain('UNAUTHORIZED');
    expect(refused).not.toContain('AUTH_WEB_SESSION_INVALID');
    // Only the presented session, and never a route that ends them all.
    expect(operation?.description).toContain('the presented session');
    expect(operation?.description).toContain('no log-out-all-devices route');
    expect(JSON.stringify(build().paths)).not.toContain(
      '/v1/auth/web-sessions/all',
    );
    expect(JSON.stringify(operation?.requestBody)).toContain(
      'web_session_token',
    );
    expect(JSON.stringify(operation)).not.toContain('Set-Cookie');
  });

  it('mints without an assertion, because issuing one is what it does', () => {
    const mint = build().paths[SANDBOX_MINT_PATH]?.post;
    const parameterRefs = (mint?.parameters ?? []).map(
      (parameter) => parameter['$ref'],
    );

    expect(parameterRefs).not.toContain('#/components/parameters/UserIdentity');
    expect(mint?.['x-identity-scope']).toBe('organization');
    expect(mint?.['x-required-scope']).toBeUndefined();
  });

  it('uses the exact public path the catalog declares, with no duplicated version prefix', () => {
    const doc = build();

    for (const operationId of V1_OPERATION_IDS) {
      const catalogued = OPERATION_CATALOG[operationId];
      const pathItem = doc.paths[catalogued.path];

      expect(pathItem).toBeDefined();
      expect(pathItem?.post?.operationId).toBe(operationId);
      expect(catalogued.path).toMatch(/^\/v1\//);
      expect(catalogued.path).not.toMatch(/^\/v1\/v1\//);
    }
  });

  it('documents each /v2 registry route with its identity scope, security and no-store', () => {
    const doc = buildOpenApiDocument(findPublicApiMajor(2)) as OpenApiDocument;

    expect(V2_PUBLIC_ROUTES.length).toBeGreaterThan(0);
    for (const [, route] of V2_PUBLIC_ROUTES) {
      const operation = doc.paths[toOpenApiPath(route.path)]?.[
        route.method.toLowerCase() as keyof OpenApiPathItem
      ] as (OpenApiOperation & Record<string, unknown>) | undefined;

      expect(operation).toBeDefined();
      expect(operation?.['x-identity-scope'] ?? null).toBe(
        route.publishedIdentityScope,
      );
      expect(operation?.security).toBeDefined();
      expect(
        operation?.responses[String(route.successStatus)]?.headers?.[
          'Cache-Control'
        ]?.schema,
      ).toEqual(
        route.cacheControl?.value
          ? { type: 'string', enum: [route.cacheControl.value] }
          : undefined,
      );
    }
  });

  it('documents each /v2 operation at its catalog path with its own method', () => {
    const major = findPublicApiMajor(2);
    expect(major).toBeDefined();
    const doc = buildOpenApiDocument(major) as OpenApiDocument;

    expect(V2_OPERATION_IDS).toHaveLength(12);
    for (const operationId of V2_OPERATION_IDS) {
      const catalogued: OperationDef = OPERATION_CATALOG[operationId];
      const pathItem = doc.paths[catalogued.path];
      const operation =
        catalogued.method === 'GET' ? pathItem?.get : pathItem?.post;

      expect(operation?.operationId).toBe(operationId);
      expect(
        operation?.parameters.map((parameter) => parameter['$ref']),
      ).toContain('#/components/parameters/CorrelationId');
      // A GET reads by path parameter and carries no body; a POST must.
      expect(operation?.requestBody === undefined).toBe(
        catalogued.method === 'GET',
      );
    }
    expect(
      Object.keys(doc.paths).filter((path) => !path.startsWith('/v2/')),
    ).toEqual([]);
  });

  it('documents the practice-session UUID and its operation-specific conflict', () => {
    const doc = buildOpenApiDocument(findPublicApiMajor(2)) as OpenApiDocument;
    const route =
      doc.paths[
        '/v2/ielts/writing/practice-sessions/{session_id}/micro-exercises'
      ]?.post;

    expect(route?.parameters).toContainEqual({
      name: 'session_id',
      in: 'path',
      required: true,
      schema:
        OPERATION_CATALOG['writing.v2.practice-sessions.micro-exercises.create']
          .pathParamsSchema.properties.session_id,
    });
    expect(route?.responses['409']).toHaveProperty(
      'description',
      'IDEMPOTENCY_CONFLICT | WRITING_SESSION_CONFLICT | WRITING_SESSION_RESTART_REQUIRED',
    );
    expect(JSON.stringify(doc.components.responses['Error409'])).not.toContain(
      'WRITING_SESSION_CONFLICT',
    );
  });

  it('embeds the exact request and response schema objects from the catalog', () => {
    const doc = build();
    const operation = doc.paths['/v1/ielts/writing/task1/grade']?.post;
    const catalogued = OPERATION_CATALOG['writing.task1.grade'];

    expect(operation?.requestBody?.content['application/json']?.schema).toBe(
      catalogued.requestSchema,
    );
  });

  it('carries the required scope, identity scope, and idempotency mode as vendor extensions', () => {
    const doc = build();
    const operation = doc.paths['/v1/ielts/writing/task1/grade']?.post;

    expect(operation?.['x-required-scope']).toBe('writing.grade');
    expect(operation?.['x-identity-scope']).toBe('user');
    expect(operation?.['x-idempotency']).toBe('required');
  });

  it('publishes the alternate scopes accepted by Writing chart uploads', () => {
    const doc = build();
    const operation = doc.paths['/v1/ielts/writing/task1/chart-uploads']?.post;

    expect(operation?.['x-required-scope']).toBe('writing.grade');
    expect(operation?.['x-accepted-scopes']).toEqual([
      'writing.grade',
      'writing.exercise',
    ]);
  });

  it('documents an ignored Idempotency-Key parameter for an operation catalogued as none', () => {
    const doc = build();
    const operation = doc.paths['/v1/ielts/speaking/grading']?.post;
    const names = operation?.parameters.map(
      (parameter) => parameter['name'] ?? parameter['$ref'],
    );

    expect(names).toContain('Idempotency-Key');
    const idempotencyKey = operation?.parameters.find(
      (parameter) => parameter['name'] === 'Idempotency-Key',
    );
    expect(idempotencyKey).toMatchObject({ required: false });
    if (typeof idempotencyKey?.['description'] !== 'string') {
      throw new Error('Speaking Idempotency-Key has no description');
    }
    expect(idempotencyKey['description']).toContain('Ignored');
  });

  it('marks Idempotency-Key required for grading operations', () => {
    const doc = build();
    const required = doc.paths[
      '/v1/ielts/writing/task1/grade'
    ]?.post?.parameters.find(
      (parameter) => parameter['name'] === 'Idempotency-Key',
    );
    const none = doc.paths['/v1/ielts/speaking/grading']?.post?.parameters.find(
      (parameter) => parameter['name'] === 'Idempotency-Key',
    );

    expect(required?.['required']).toBe(true);
    expect(none?.['required']).toBe(false);
  });

  it('references the correlation id header on every operation', () => {
    const doc = build();

    for (const operationId of V1_OPERATION_IDS) {
      const path = OPERATION_CATALOG[operationId].path;
      const refs = doc.paths[path]?.post?.parameters.map(
        (parameter) => parameter['$ref'],
      );

      expect(refs).toContain('#/components/parameters/CorrelationId');
    }
  });

  it('documents generated user identities on eligible start routes in both majors', () => {
    const v1 = build();
    const v2 = buildOpenApiDocument(findPublicApiMajor(2)) as OpenApiDocument;

    for (const [doc, path, status] of [
      [v1, '/v1/ielts/writing/task1/grade', '200'],
      [v1, '/v1/ielts/writing/task1/chart-uploads', '201'],
      [v1, '/v1/speaking/audio/uploads', '201'],
      [v1, '/v1/ielts/speaking/grading-json', '200'],
      [v2, '/v2/ielts/writing/micro-exercises/grade', '200'],
      [v2, '/v2/ielts/speaking/questions/grade', '200'],
    ] as const) {
      const operation = doc.paths[path]?.post;
      expect(operation?.parameters).toContainEqual({
        $ref: '#/components/parameters/OptionalUserIdentity',
      });
      expect(
        operation?.responses[status]?.headers?.['X-User-Identity'],
      ).toMatchObject({
        schema: { type: 'string' },
      });
      expect(doc.components.parameters['OptionalUserIdentity']).toMatchObject({
        name: 'X-User-Identity',
        in: 'header',
        required: false,
      });
    }

    for (const operation of [
      v1.paths['/v1/speaking/audio/uploads/{asset_id}/complete']?.post,
      v2.paths['/v2/ielts/speaking/grading-jobs']?.post,
      v2.paths['/v2/ielts/speaking/responses/{response_id}']?.get,
    ]) {
      expect(operation?.parameters).toContainEqual({
        $ref: '#/components/parameters/UserIdentity',
      });
      expect(
        operation?.responses['200']?.headers?.['X-User-Identity'],
      ).toBeUndefined();
    }
    expect(v2.components.parameters['UserIdentity']).toMatchObject({
      name: 'X-User-Identity',
      in: 'header',
      required: true,
    });
    expect(
      v1.paths['/v1/ielts/speaking/grading-json']?.post?.description,
    ).toContain('catalogue sample');
  });

  it('declares the organization API key as a security scheme, not a bare header parameter', () => {
    const doc = build();

    expect(doc.components.securitySchemes['ApiKeyAuth']).toMatchObject({
      type: 'apiKey',
      in: 'header',
      name: 'X-API-Key',
    });
    expect(doc.security).toEqual([{ ApiKeyAuth: [] }]);
    expect(doc.components.securitySchemes['BearerAuth']).toMatchObject({
      type: 'http',
      scheme: 'bearer',
      bearerFormat: 'JWT',
    });
  });

  it('documents every error code actually reachable in the current runtime', () => {
    const doc = build();
    const operation = doc.paths['/v1/ielts/writing/task1/grade']?.post;

    expect(Object.keys(operation?.responses ?? {}).sort()).toEqual(
      [
        '200',
        '409',
        '400',
        '401',
        '403',
        '404',
        '413',
        '429',
        '500',
        '502',
        '503',
        '504',
      ].sort(),
    );
    expect(doc.components.responses['Error503']).toBeDefined();
    expect(doc.components.responses['Error404']).toBeDefined();
    expect(doc.components.responses['Error409']).toBeDefined();
    expect(JSON.stringify(doc.components.responses['Error404'])).toContain(
      'NOT_FOUND',
    );
    expect(JSON.stringify(doc.components.responses['Error429'])).toContain(
      'CONCURRENCY_LIMIT',
    );
    expect(JSON.stringify(doc.components.responses['Error403'])).not.toContain(
      'IDENTITY_CONFIG_REQUIRED',
    );
  });

  // Registration has a 503 for bounded Argon2 admission. Email delivery is
  // still outside the request after the outbox change (ADR-0074); the only
  // email 503 is the backlog refusal, taken before anything is written.
  it('publishes Argon2 capacity and the backlog refusal without reviving request-time email failures', () => {
    const doc = build();

    expect(JSON.stringify(doc)).not.toContain(
      'AUTH_EMAIL_DELIVERY_UNAVAILABLE',
    );
    expect(
      JSON.stringify(doc.paths['/v1/auth/register']?.post?.responses['503']),
    ).toContain('Error503');
    for (const path of [
      ORGANIZATION_INVITATION_PATH,
      '/v1/auth/resend-verification',
      '/v1/auth/forgot-password',
    ]) {
      expect(doc.paths[path]?.post?.responses['503']).toBeDefined();
    }
    expect(JSON.stringify(doc.components.responses['Error503'])).toContain(
      'EMAIL_DELIVERY_BACKLOGGED',
    );
  });

  it('documents stable retry fields on every error response', () => {
    const doc = build();
    const response = doc.components.responses['Error429'];

    expect(response).toMatchObject({
      content: {
        'application/json': {
          schema: {
            properties: {
              error: {
                properties: {
                  retryable: { type: 'boolean' },
                  retry_after_ms: { type: 'integer', minimum: 0 },
                },
              },
            },
          },
        },
      },
    });

    const schema = response as {
      readonly content: {
        readonly 'application/json': {
          readonly schema: {
            readonly properties: {
              readonly error: {
                readonly required: readonly string[];
              };
            };
          };
        };
      };
    };
    expect(
      schema.content['application/json'].schema.properties.error.required,
    ).toEqual(
      expect.arrayContaining(['code', 'message', 'request_id', 'retryable']),
    );
    expect(
      schema.content['application/json'].schema.properties.error.required,
    ).not.toContain('retry_after_ms');
  });

  it('documents the replay marker on required idempotent success responses', () => {
    const operation = build().paths['/v1/ielts/writing/task1/grade']?.post;
    const success = operation?.responses['200'] as {
      readonly headers?: Record<string, unknown>;
    };

    expect(success.headers?.['Idempotent-Replay']).toMatchObject({
      schema: { type: 'string', enum: ['true'] },
    });
  });

  it('does not advertise idempotency conflicts for operations catalogued as none', () => {
    const operation = build().paths['/v1/ielts/speaking/grading']?.post;

    expect(operation?.responses['409']).toBeUndefined();
  });

  it('documents the unauthenticated Speaking questions route as implemented', () => {
    const operation = build().paths[SPEAKING_QUESTIONS_PATH]?.get;
    const partParameter = operation?.parameters.find(
      (parameter) => parameter['name'] === 'part',
    );
    const success = operation?.responses['200'] as {
      readonly headers?: Record<string, unknown>;
      readonly content?: Record<string, { readonly schema: unknown }>;
    };
    const responseSchema = JSON.stringify(
      success?.content?.['application/json']?.schema,
    );

    expect(operation).toMatchObject({
      operationId: 'speaking.questions',
      security: [],
    });
    expect(partParameter).toMatchObject({
      name: 'part',
      in: 'query',
      required: false,
    });
    expect(JSON.stringify(partParameter?.['schema'])).toContain('"1"');
    expect(JSON.stringify(partParameter?.['schema'])).toContain('"2"');
    expect(JSON.stringify(partParameter?.['schema'])).toContain('"3"');
    expect(responseSchema).toContain('"part"');
    expect(responseSchema).toContain('"questions"');
    expect(responseSchema).toContain('"question_id"');
    expect(responseSchema).toContain('"prompt_text"');
    expect(responseSchema).toContain('"audio_url"');
    expect(responseSchema).toContain('"request_id"');
    expect(responseSchema).toContain('"speaking.questions"');
    expect(responseSchema).not.toContain('"timing"');
    expect(success?.headers?.['Cache-Control']).toBeDefined();
    expect(operation?.responses['400']).toBeDefined();
    expect(operation?.responses['500']).toBeDefined();
  });

  it('documents Speaking Audio intent ownership, direct upload, refresh, and completion', () => {
    const paths = build().paths;
    const create = paths['/v1/speaking/audio/uploads']?.post;
    const refresh =
      paths['/v1/speaking/audio/uploads/{asset_id}/refresh']?.post;
    const complete =
      paths['/v1/speaking/audio/uploads/{asset_id}/complete']?.post;

    expect(create).toMatchObject({
      operationId: 'speaking.audioUploads.create',
      security: [{ ApiKeyAuth: [] }],
      'x-identity-scope': 'user',
      'x-required-scope': 'speaking.grade',
    });
    expect(create?.parameters).toContainEqual({
      $ref: '#/components/parameters/OptionalUserIdentity',
    });
    expect(create?.description).toContain('five-minute');
    expect(create?.responses['201']?.headers?.['Cache-Control']).toBeDefined();
    expect(create?.responses['503']).toBeDefined();

    expect(refresh).toMatchObject({
      operationId: 'speaking.audioUploads.refresh',
      security: [{ ApiKeyAuth: [] }],
      'x-required-scope': 'speaking.grade',
    });
    expect(refresh?.parameters).toContainEqual(
      expect.objectContaining({ name: 'asset_id', in: 'path', required: true }),
    );
    expect(refresh?.responses['200']).toBeDefined();
    expect(refresh?.responses['404']).toBeDefined();

    expect(complete).toMatchObject({
      operationId: 'speaking.audioUploads.complete',
      security: [{ ApiKeyAuth: [] }],
      'x-required-scope': 'speaking.grade',
    });
    expect(complete?.responses['201']).toBeDefined();
    expect(complete?.responses['200']).toBeDefined();
    expect(complete?.description).toContain('30 days');
  });

  it('documents every GET route HEAD variant without a response body', () => {
    const paths = build().paths;

    for (const pathItem of Object.values(paths)) {
      if (pathItem?.get === undefined) {
        continue;
      }

      const head = pathItem.head;
      expect(head).toMatchObject({
        operationId: `${pathItem.get.operationId}.head`,
        security: pathItem.get.security,
      });

      for (const response of Object.values(head?.responses ?? {})) {
        expect(response).not.toHaveProperty('content');
      }
    }
  });

  it('takes the document version from the major rather than hardcoding one', () => {
    expect(
      (
        buildOpenApiDocument({
          major: 1,
          contractVersion: '1.9.9',
          status: 'supported',
          releasedAt: '2026-10-27',
        }) as OpenApiDocument
      ).info.version,
    ).toBe('1.9.9');
  });
  it('matches path template placeholders to declared path parameters case-sensitively', () => {
    const doc = build();
    const methods: readonly (keyof OpenApiPathItem)[] = [
      'get',
      'head',
      'put',
      'post',
      'patch',
      'delete',
    ];

    for (const [pathKey, pathItem] of Object.entries(doc.paths)) {
      const templateParams = [...pathKey.matchAll(/\{([^}]+)\}/g)].map(
        (m) => m[1] ?? '',
      );

      for (const method of methods) {
        const operation = pathItem[method];
        if (operation === undefined) continue;
        const pathParams = operation.parameters
          .filter(
            (param) =>
              param['in'] === 'path' && typeof param['name'] === 'string',
          )
          .map((param) => String(param['name']));

        expect([...pathParams].sort((a, b) => a.localeCompare(b))).toEqual(
          [...templateParams].sort((a, b) => a.localeCompare(b)),
        );
      }
    }
  });
});
