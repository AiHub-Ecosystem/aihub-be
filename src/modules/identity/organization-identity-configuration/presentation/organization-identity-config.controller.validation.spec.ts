import { Value } from '@sinclair/typebox/value';

import { AppError } from '@/common/errors/app-error';
import { ReadOrganizationIdentityConfigResponseSchema } from '@/contracts/organization/identity-config';
import { TEST_RSA_2048_MODULUS } from '@/modules/identity/testing/jwks-key-provider.spec-support';
import {
  OrganizationIdentityConfigHarness,
  REQUEST_ID,
  USER_ID,
  config,
  expectError,
  expectErrorCode,
  identityConfigBody,
} from '../../../../../test/support/identity/organization-identity-config.controller.spec-support';

describe('Organization identity configuration HTTP flow', () => {
  const harness = new OrganizationIdentityConfigHarness();

  beforeAll(() => harness.init());

  afterAll(() => harness.close());

  beforeEach(() => harness.reset());

  it('refuses a deeply nested open-ended body as INVALID_REQUEST, not a 500', async () => {
    // Sent as raw JSON: the body arrives as text over HTTP, and an object
    // payload would be stringified by the inject harness first.
    const body = `{"issuer":"https://acme.edu","jwks_url":null,"public_keys_jwks":{"keys":[{"kty":"RSA","nested":${'['.repeat(20_000)}"leaf"${']'.repeat(20_000)}}]}}`;
    const response = await harness.set(body);

    expect(response.statusCode).toBe(400);
    expectErrorCode(response, 'INVALID_REQUEST');
  });

  it('classifies a valid HTTP response with unsupported JWKS as invalid', async () => {
    harness.validateRemote.mockRejectedValueOnce(
      new AppError({
        code: 'IDENTITY_JWKS_INVALID',
        message: 'Public JWKS is invalid',
        retryable: false,
      }),
    );

    const response = await harness.set({
      issuer: 'https://acme.edu',
      jwks_url: 'https://acme.edu/keys',
    });

    expect(response.statusCode).toBe(400);
    expectError(response, {
      code: 'IDENTITY_JWKS_INVALID',
      retryable: false,
    });
    expect(harness.configs.saveForOwner.mock.calls).toHaveLength(0);
  });

  it.each([
    ['blocked private destination', 'https://10.0.0.8/keys'],
    ['rejected redirect', 'https://acme.edu/redirect'],
  ])('returns the safe unsafe-URL error for a %s', async (_reason, url) => {
    harness.validateRemote.mockRejectedValueOnce(
      new AppError({
        code: 'IDENTITY_JWKS_URL_UNSAFE',
        message: 'JWKS URL is not safe',
        retryable: false,
      }),
    );

    const response = await harness.set({
      issuer: 'https://acme.edu',
      jwks_url: url,
    });

    expect(response.statusCode).toBe(400);
    expectError(response, {
      code: 'IDENTITY_JWKS_URL_UNSAFE',
      message: 'JWKS URL is not safe',
      retryable: false,
    });
    expect(response.payload).not.toContain('10.0.0.8');
    expect(response.payload).not.toContain('acme.edu');
    expect(harness.configs.saveForOwner.mock.calls).toHaveLength(0);
  });

  it.each<[string, () => void]>([
    ['admin', () => (harness.admission.callerRole = 'admin')],
    ['member', () => (harness.admission.callerRole = 'member')],
    ['disabled owner', () => (harness.admission.callerStatus = 'disabled')],
    ['non-member', () => (harness.admission.callerMembershipExists = false)],
    [
      'owner of a suspended Organization',
      () => (harness.admission.organizationStatus = 'suspended'),
    ],
  ])(
    'gives a %s the same denial before URL validation or persistence',
    async (_label, arrange) => {
      arrange();

      const response = await harness.set({
        issuer: 'https://acme.edu',
        jwks_url: 'https://acme.edu/keys',
      });

      expect(response.statusCode).toBe(403);
      expectError(response, {
        code: 'FORBIDDEN',
        message: 'Organization identity configuration access is forbidden',
      });
      expect(harness.validateRemote).not.toHaveBeenCalled();
      expect(harness.configs.saveForOwner.mock.calls).toHaveLength(0);
      expect(harness.purgeJwks).not.toHaveBeenCalled();
    },
  );

  it.each([
    ['missing', {}],
    ['invalid', { authorization: 'Bearer invalid.token.value' }],
  ])('rejects %s PUT Bearer credentials', async (_label, headers) => {
    const response = await harness.set(
      {
        issuer: 'https://acme.edu',
        public_keys_jwks: {
          keys: [{ kty: 'RSA', n: TEST_RSA_2048_MODULUS, e: 'AQAB' }],
        },
      },
      headers,
    );

    expect(response.statusCode).toBe(401);
    expect(harness.configs.saveForOwner.mock.calls).toHaveLength(0);
  });

  it('maps an issuer already used by another Organization to a safe conflict', async () => {
    harness.configs.saveForOwner.mockRejectedValueOnce(
      new AppError({
        code: 'ORGANIZATION_IDENTITY_ISSUER_CONFLICT',
        message: 'Identity configuration conflicts with existing state',
        retryable: false,
      }),
    );

    const response = await harness.set({
      issuer: 'https://other.edu',
      jwks_url: 'https://other.edu/jwks.json',
    });

    expect(response.statusCode).toBe(409);
    expectErrorCode(response, 'ORGANIZATION_IDENTITY_ISSUER_CONFLICT');
    expect(JSON.stringify(response.json<unknown>())).not.toContain(
      'another Organization',
    );
    expect(harness.purgeJwks).not.toHaveBeenCalled();
  });

  it('retries cache purge after a durable save without duplicating its audit event', async () => {
    harness.purgeJwks.mockRejectedValueOnce(
      new Error('Redis host and password'),
    );
    const payload = {
      issuer: 'https://acme.edu',
      jwks_url: 'https://acme.edu/jwks.json',
    };

    const failed = await harness.set(payload);
    const retried = await harness.set(payload);

    expect(failed.statusCode).toBe(503);
    expectError(failed, {
      code: 'IDENTITY_CONFIG_CACHE_UNAVAILABLE',
      retryable: true,
    });
    expect(JSON.stringify(failed.json<unknown>())).not.toContain('Redis host');
    expect(retried.statusCode).toBe(200);
    expect(harness.purgeJwks).toHaveBeenCalledTimes(2);
    expect(harness.configs.saveForOwner.mock.calls).toHaveLength(2);
    expect(harness.auditWrites).toBe(1);
  });

  it('preserves a disabled status when an owner replaces the configuration', async () => {
    harness.result = config({ status: 'disabled' });

    const response = await harness.set({
      issuer: 'https://acme.edu',
      jwks_url: 'https://acme.edu/jwks.json',
    });

    expect(response.statusCode).toBe(200);
    expect(identityConfigBody(response).data).toMatchObject({
      configured: true,
      status: 'disabled',
    });
  });

  it('returns the complete public configuration for an owner', async () => {
    const response = await harness.read();

    expect(response.statusCode).toBe(200);
    expect(response.json<unknown>()).toEqual({
      data: {
        configured: true,
        issuer: 'https://acme.edu',
        jwks_url: 'https://acme.edu/.well-known/jwks.json',
        public_keys_jwks: {
          keys: [
            {
              kty: 'RSA',
              n: TEST_RSA_2048_MODULUS,
              e: 'AQAB',
              kid: 'rsa-1',
              alg: 'RS256',
            },
          ],
        },
        allowed_algorithms: ['RS256', 'ES256'],
        max_assertion_ttl_seconds: 300,
        status: 'active',
        updated_at: '2026-09-22T12:34:56.000Z',
      },
      meta: { request_id: REQUEST_ID },
    });
    expect(
      Value.Check(
        ReadOrganizationIdentityConfigResponseSchema,
        response.json<unknown>(),
      ),
    ).toBe(true);
  });

  it('returns a disabled row as configured with its disabled status', async () => {
    harness.result = config({ status: 'disabled' });

    const response = await harness.read();

    expect(response.statusCode).toBe(200);
    expect(identityConfigBody(response).data).toMatchObject({
      configured: true,
      status: 'disabled',
    });
  });

  it('returns null for the unused key source', async () => {
    harness.result = config({ publicKeysJwks: null });

    const response = await harness.read();

    expect(response.statusCode).toBe(200);
    expect(identityConfigBody(response).data).toMatchObject({
      jwks_url: 'https://acme.edu/.well-known/jwks.json',
      public_keys_jwks: null,
    });
    expect(
      Value.Check(
        ReadOrganizationIdentityConfigResponseSchema,
        response.json<unknown>(),
      ),
    ).toBe(true);
  });

  it('returns only configured=false when no row exists', async () => {
    harness.result = null;

    const response = await harness.read();

    expect(response.statusCode).toBe(200);
    expect(response.json<unknown>()).toEqual({
      data: { configured: false },
      meta: { request_id: REQUEST_ID },
    });
    expect(
      Value.Check(
        ReadOrganizationIdentityConfigResponseSchema,
        response.json<unknown>(),
      ),
    ).toBe(true);
  });

  it.each<[string, () => void]>([
    ['an admin', () => (harness.admission.callerRole = 'admin')],
    ['a member', () => (harness.admission.callerRole = 'member')],
    ['a disabled owner', () => (harness.admission.callerStatus = 'disabled')],
    ['a non-member', () => (harness.admission.callerMembershipExists = false)],
    [
      'an owner of a suspended Organization',
      () => (harness.admission.organizationStatus = 'suspended'),
    ],
  ])(
    'gives %s the same denial without reading configuration',
    async (_label, arrange) => {
      arrange();

      const response = await harness.read();

      expect({
        status: response.statusCode,
        body: response.json<unknown>(),
      }).toEqual({
        status: 403,
        body: {
          error: {
            code: 'FORBIDDEN',
            message: 'Organization identity configuration access is forbidden',
            request_id: REQUEST_ID,
            retryable: false,
          },
        },
      });
      expect(harness.configs.findByOrganizationId.mock.calls).toHaveLength(0);
    },
  );

  it.each([
    ['missing', {}],
    ['invalid', { authorization: 'Bearer invalid.token.value' }],
  ])('rejects %s Bearer credentials', async (_label, headers) => {
    const response = await harness.read(headers);

    expect(response.statusCode).toBe(401);
    expect(harness.configs.findByOrganizationId.mock.calls).toHaveLength(0);
  });

  it('scopes membership and configuration reads to the path Organization', async () => {
    const response = await harness.read(
      { authorization: 'Bearer valid.token.value' },
      '/v1/organizations/org_other/identity-config',
    );

    expect(response.statusCode).toBe(200);
    expect(
      harness.admission.membership.resolveMembership.mock.calls,
    ).toContainEqual([
      expect.objectContaining({ organizationId: 'org_other', userId: USER_ID }),
    ]);
    expect(harness.configs.findByOrganizationId.mock.calls).toContainEqual([
      'org_other',
    ]);
  });

  it('returns public JWK fields without private key members', async () => {
    const response = await harness.read();
    const configBody = identityConfigBody(response).data;
    if (!configBody.configured || configBody.public_keys_jwks === null) {
      throw new Error('expected configured public keys');
    }
    const key = configBody.public_keys_jwks.keys[0];
    if (key === undefined) throw new Error('expected a public key');

    expect(Object.keys(key)).not.toEqual(
      expect.arrayContaining(['d', 'p', 'q', 'dp', 'dq', 'qi', 'oth', 'k']),
    );
  });

  it.each(['d', 'p', 'q', 'dp', 'dq', 'qi', 'oth', 'k'])(
    'rejects private JWK member %s in the published response schema',
    async (member) => {
      const response = await harness.read();
      const body = identityConfigBody(response);
      if (!body.data.configured || body.data.public_keys_jwks === null) {
        throw new Error('expected configured public keys');
      }
      const firstKey = body.data.public_keys_jwks.keys[0];
      if (firstKey === undefined) throw new Error('expected a public key');
      const unsafeBody = {
        ...body,
        data: {
          ...body.data,
          public_keys_jwks: {
            keys: [{ ...firstKey, [member]: 'private' }],
          },
        },
      };

      expect(
        Value.Check(ReadOrganizationIdentityConfigResponseSchema, unsafeBody),
      ).toBe(false);
    },
  );
});
