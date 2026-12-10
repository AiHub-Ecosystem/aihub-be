import { isRecord } from '@/common/is-record';
import {
  ORGANIZATION_API_KEY_ITEM_PATH,
  ORGANIZATION_API_KEY_REVOKE_OPERATION_ID,
  ORGANIZATION_API_KEY_ROTATE_OPERATION_ID,
  ORGANIZATION_API_KEY_ROTATE_PATH,
  ORGANIZATION_AUDIT_EVENT_OPERATION_ID,
  ORGANIZATION_AUDIT_EVENT_PATH,
  ORGANIZATION_ITEM_PATH,
  ORGANIZATION_MEMBER_CHANGE_ROLE_OPERATION_ID,
  ORGANIZATION_MEMBER_DISABLE_OPERATION_ID,
  ORGANIZATION_MEMBER_PATH,
  ORGANIZATION_MEMBER_TRANSFER_OPERATION_ID,
  ORGANIZATION_MEMBER_TRANSFER_PATH,
  build,
} from '../../../test/support/openapi/build-openapi-document.spec-support';

describe('buildOpenApiDocument', () => {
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
