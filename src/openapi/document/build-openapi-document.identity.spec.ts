import { isRecord } from '@/common/is-record';
import { toOpenApiPath } from '@/openapi/shared/openapi-path';
import {
  ORGANIZATION_API_KEY_ITEM_PATH,
  ORGANIZATION_API_KEY_LIST_OPERATION_ID,
  ORGANIZATION_API_KEY_OPERATION_ID,
  ORGANIZATION_API_KEY_PATH,
  ORGANIZATION_API_KEY_REVOKE_OPERATION_ID,
  ORGANIZATION_API_KEY_ROTATE_OPERATION_ID,
  ORGANIZATION_API_KEY_ROTATE_PATH,
  ORGANIZATION_AUDIT_EVENT_OPERATION_ID,
  ORGANIZATION_AUDIT_EVENT_PATH,
  ORGANIZATION_IDENTITY_CONFIG_PATH,
  ORGANIZATION_INVITATION_ACCEPT_OPERATION_ID,
  ORGANIZATION_INVITATION_ACCEPT_PATH,
  ORGANIZATION_INVITATION_ITEM_PATH,
  ORGANIZATION_INVITATION_LIST_OPERATION_ID,
  ORGANIZATION_INVITATION_OPERATION_ID,
  ORGANIZATION_INVITATION_PATH,
  ORGANIZATION_INVITATION_REVOKE_OPERATION_ID,
  ORGANIZATION_ITEM_PATH,
  ORGANIZATION_MEMBERSHIP_LIST_OPERATION_ID,
  ORGANIZATION_MEMBERSHIP_LIST_PATH,
  ORGANIZATION_MEMBER_CHANGE_ROLE_OPERATION_ID,
  ORGANIZATION_MEMBER_DISABLE_OPERATION_ID,
  ORGANIZATION_MEMBER_PATH,
  ORGANIZATION_MEMBER_TRANSFER_OPERATION_ID,
  ORGANIZATION_MEMBER_TRANSFER_PATH,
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
});
