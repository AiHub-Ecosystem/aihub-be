import {
  ORGANIZATION_API_KEY_LIST_OPERATION_ID,
  ORGANIZATION_API_KEY_OPERATION_ID,
  ORGANIZATION_API_KEY_PATH,
  ORGANIZATION_IDENTITY_CONFIG_PATH,
  ORGANIZATION_MEMBERSHIP_LIST_OPERATION_ID,
  ORGANIZATION_MEMBERSHIP_LIST_PATH,
  build,
} from '../../../test/support/openapi/build-openapi-document.spec-support';

describe('buildOpenApiDocument', () => {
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
});
