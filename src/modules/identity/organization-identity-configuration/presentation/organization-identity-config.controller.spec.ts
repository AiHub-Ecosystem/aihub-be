import { AppError } from '@/common/errors/app-error';
import { TEST_RSA_2048_MODULUS } from '@/modules/identity/testing/jwks-key-provider.spec-support';
import {
  OrganizationIdentityConfigHarness,
  REQUEST_ID,
  expectError,
  expectErrorCode,
} from '../../../../../test/support/identity/organization-identity-config.controller.spec-support';

describe('Organization identity configuration HTTP flow', () => {
  const harness = new OrganizationIdentityConfigHarness();

  beforeAll(() => harness.init());

  afterAll(() => harness.close());

  beforeEach(() => harness.reset());
  it.each([
    ['an empty issuer', { issuer: '', jwks_url: 'https://acme.edu/keys' }],
    [
      'invalid inline keys',
      { issuer: 'https://acme.edu', public_keys_jwks: 42 },
    ],
  ])(
    'counts malformed saves with %s before refusing any JWKS fetch',
    async (_label, payload) => {
      for (let attempt = 0; attempt < 10; attempt += 1) {
        expect((await harness.set(payload)).statusCode).toBe(400);
      }

      const response = await harness.set({
        issuer: 'https://acme.edu',
        jwks_url: 'https://acme.edu/keys',
      });

      expect(response.statusCode).toBe(429);
      expect(response.headers['retry-after']).toBe('900');
      expectError(response, {
        code: 'RATE_LIMITED',
        retryable: true,
        retry_after_ms: 900_000,
      });
      expect(harness.validateRemote).not.toHaveBeenCalled();
      expect(harness.configs['saveForOwner']).not.toHaveBeenCalled();
    },
  );

  it('shares exactly ten save attempts across Organizations and resets the window', async () => {
    const payload = {
      issuer: 'https://acme.edu',
      jwks_url: 'https://acme.edu/keys',
    };
    for (let attempt = 0; attempt < 10; attempt += 1) {
      const url = `/v1/organizations/org_${attempt}/identity-config`;
      expect((await harness.set(payload, undefined, url)).statusCode).toBe(200);
    }

    expect((await harness.set(payload)).statusCode).toBe(429);
    expect(harness.validateRemote).toHaveBeenCalledTimes(10);
    harness.now += 15 * 60_000;
    expect((await harness.set(payload)).statusCode).toBe(200);
  });

  it('counts authorization denials and invalid path or precondition attempts', async () => {
    const payload = {
      issuer: 'https://acme.edu',
      jwks_url: 'https://acme.edu/keys',
    };
    harness.admission.callerRole = 'member';
    expect((await harness.set(payload)).statusCode).toBe(403);
    harness.admission.callerRole = 'owner';
    expect(
      (
        await harness.set(
          payload,
          undefined,
          '/v1/organizations/invalid/identity-config',
        )
      ).statusCode,
    ).toBe(400);
    for (let attempt = 0; attempt < 8; attempt += 1) {
      expect(
        (
          await harness.set(payload, {
            authorization: 'Bearer valid.token.value',
            'if-match': 'invalid',
          })
        ).statusCode,
      ).toBe(400);
    }

    expect((await harness.set(payload)).statusCode).toBe(429);
    expect(harness.validateRemote).not.toHaveBeenCalled();
  });

  it('does not charge the save budget for rejected credentials or reads', async () => {
    const payload = {
      issuer: 'https://acme.edu',
      jwks_url: 'https://acme.edu/keys',
    };
    for (let attempt = 0; attempt < 11; attempt += 1) {
      expect(
        (
          await harness.set(payload, {
            authorization: 'Bearer invalid.token.value',
          })
        ).statusCode,
      ).toBe(401);
      expect((await harness.read()).statusCode).toBe(200);
    }
    for (let attempt = 0; attempt < 10; attempt += 1) {
      expect((await harness.set(payload)).statusCode).toBe(200);
    }
    expect((await harness.set(payload)).statusCode).toBe(429);
  });

  it('creates an identity configuration through the owner Bearer route', async () => {
    const response = await harness.set({
      issuer: 'https://acme.edu',
      jwks_url: 'https://acme.edu/.well-known/jwks.json',
    });

    expect(response.statusCode).toBe(200);
    expect(response.json<unknown>()).toMatchObject({
      data: {
        configured: true,
        issuer: 'https://acme.edu',
        jwks_url: 'https://acme.edu/.well-known/jwks.json',
        public_keys_jwks: null,
        allowed_algorithms: ['RS256', 'ES256'],
        max_assertion_ttl_seconds: 300,
        status: 'active',
      },
      meta: { request_id: REQUEST_ID },
    });
  });

  it.each([
    ['no key source', { issuer: 'https://acme.edu' }],
    [
      'both key sources',
      {
        issuer: 'https://acme.edu',
        jwks_url: 'https://acme.edu/keys',
        public_keys_jwks: {
          keys: [{ kty: 'RSA', n: TEST_RSA_2048_MODULUS, e: 'AQAB' }],
        },
      },
    ],
    [
      'private key material',
      {
        issuer: 'https://acme.edu',
        public_keys_jwks: {
          keys: [
            {
              kty: 'RSA',
              n: TEST_RSA_2048_MODULUS,
              e: 'AQAB',
              d: 'private-material',
            },
          ],
        },
      },
    ],
    [
      'invalid inline JWKS',
      {
        issuer: 'https://acme.edu',
        public_keys_jwks: { keys: [] },
      },
    ],
    [
      // 2,048 characters, 6,144 UTF-8 bytes: past the 2,704-byte btree entry
      // limit of the issuer's unique index, which answered 500.
      'an issuer past 2,048 UTF-8 bytes',
      {
        issuer: '漢'.repeat(2_048),
        jwks_url: 'https://acme.edu/keys',
      },
    ],
  ])(
    'rejects %s without touching storage or cache',
    async (_label, payload) => {
      const response = await harness.set(payload);

      expect(response.statusCode).toBe(400);
      expectErrorCode(
        response,
        _label === 'private key material' || _label === 'invalid inline JWKS'
          ? 'IDENTITY_JWKS_INVALID'
          : 'INVALID_REQUEST',
      );
      expect(harness.configs.saveForOwner.mock.calls).toHaveLength(0);
      expect(harness.purgeJwks).not.toHaveBeenCalled();
      expect(JSON.stringify(response.json<unknown>())).not.toContain(
        'private-material',
      );
    },
  );

  it.each([
    ['network failure', true],
    ['timeout', true],
    ['upstream 5xx', true],
    ['upstream 429', true],
    ['upstream 404', false],
  ])(
    'returns a stable source-unavailable response for %s',
    async (_reason, retryable) => {
      harness.validateRemote.mockRejectedValueOnce(
        new AppError({
          code: 'IDENTITY_JWKS_SOURCE_UNAVAILABLE',
          message: 'JWKS source is unavailable',
          retryable,
        }),
      );

      const response = await harness.set({
        issuer: 'https://acme.edu',
        jwks_url: 'https://acme.edu/keys',
      });

      expect(response.statusCode).toBe(503);
      expectError(response, {
        code: 'IDENTITY_JWKS_SOURCE_UNAVAILABLE',
        message: 'JWKS source is unavailable',
        retryable,
      });
      expect(harness.configs.saveForOwner.mock.calls).toHaveLength(0);
    },
  );

  it('rejects invalid public key material with the stable JWKS error', async () => {
    const response = await harness.set({
      issuer: 'https://acme.edu',
      public_keys_jwks: {
        keys: [{ kty: 'RSA', n: 'not_base64url!', e: 'AQAB' }],
      },
    });

    expect(response.statusCode).toBe(400);
    expectError(response, {
      code: 'IDENTITY_JWKS_INVALID',
      retryable: false,
    });
    expect(harness.configs.saveForOwner.mock.calls).toHaveLength(0);
  });

  it('classifies a non-HTTPS source as unsafe before fetching', async () => {
    const response = await harness.set({
      issuer: 'https://acme.edu',
      jwks_url: 'http://id.acme.edu/keys',
    });

    expect(response.statusCode).toBe(400);
    expectError(response, {
      code: 'IDENTITY_JWKS_URL_UNSAFE',
      retryable: false,
    });
    expect(harness.validateRemote).not.toHaveBeenCalled();
  });
});
