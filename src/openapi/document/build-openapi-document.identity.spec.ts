import { toOpenApiPath } from '@/openapi/shared/openapi-path';
import {
  ORGANIZATION_INVITATION_ACCEPT_OPERATION_ID,
  ORGANIZATION_INVITATION_ACCEPT_PATH,
  ORGANIZATION_INVITATION_ITEM_PATH,
  ORGANIZATION_INVITATION_LIST_OPERATION_ID,
  ORGANIZATION_INVITATION_OPERATION_ID,
  ORGANIZATION_INVITATION_PATH,
  ORGANIZATION_INVITATION_REVOKE_OPERATION_ID,
  ORGANIZATION_ROSTER_OPERATION_ID,
  ORGANIZATION_ROSTER_PATH,
  type OpenApiOperation,
  type OpenApiPathItem,
  V1_PUBLIC_ROUTES,
  build,
} from '../../../test/support/openapi/build-openapi-document.spec-support';

describe('buildOpenApiDocument', () => {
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
      // oxlint-disable-next-line typescript/no-unnecessary-type-assertion -- path-item keys are narrowed from a dynamic method name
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

      // oxlint-disable-next-line typescript/no-unnecessary-type-assertion -- security is unknown on the widened operation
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
});
