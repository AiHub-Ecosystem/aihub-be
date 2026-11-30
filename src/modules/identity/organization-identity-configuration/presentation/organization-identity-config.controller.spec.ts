import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import { Value } from '@sinclair/typebox/value';

import { AppModule } from '@/app.module';
import { AppError } from '@/common/errors/app-error';
import { ReadOrganizationIdentityConfigResponseSchema } from '@/contracts/organization/identity-config';
import { AUTH_RATE_LIMITER } from '@/modules/auth/rate-limit/application/auth-rate-limiter.port';
import { LimiterFake } from '@/modules/auth/testing/local-auth.controller.spec-support';
import {
  ORGANIZATION_IDENTITY_CONFIG_REPOSITORY,
  type OrganizationIdentityConfigRepositoryPort,
  type SaveOrganizationIdentityConfigInput,
  type StoredOrganizationIdentityConfig,
} from '@/modules/identity/organization-identity-configuration/application/organization-identity-config-repository.port';
import {
  OrganizationAdmissionHarness,
  applyOrganizationAdmissionModuleOverrides,
  initOrganizationTestApp,
} from '@/modules/identity/testing/organization-admission.spec-support';
import { JWKS_CACHE } from '@/modules/identity/user-assertions/application/jwks-cache.port';
import { JWKS_KEY_PROVIDER } from '@/modules/identity/user-assertions/application/jwks-key-provider.port';

const USER_ID = 'usr_01J00000000000000000000000';
const ORGANIZATION_ID = 'org_acme';
const REQUEST_ID = 'req_01J00000000000000000000000';
const IDENTITY_CONFIG_URL = `/v1/organizations/${ORGANIZATION_ID}/identity-config`;
const purgeJwks = jest.fn(async (_organizationId: string) => undefined);
const validateRemote = jest.fn(async (_url: string) => ({ keys: [] }));

function identityConfigBody(response: { json(): unknown }) {
  return Value.Parse(
    ReadOrganizationIdentityConfigResponseSchema,
    response.json(),
  );
}

function expectErrorCode(response: { json(): unknown }, code: string): void {
  expect(response.json()).toMatchObject({ error: { code } });
}

function expectError(response: { json(): unknown }, error: object): void {
  expect(response.json()).toMatchObject({ error });
}

function config(
  overrides: Partial<StoredOrganizationIdentityConfig> = {},
): StoredOrganizationIdentityConfig {
  return {
    organizationId: ORGANIZATION_ID,
    issuer: 'https://acme.edu',
    jwksUrl: 'https://acme.edu/.well-known/jwks.json',
    publicKeysJwks: {
      keys: [
        {
          kty: 'RSA',
          n: 'AQAB',
          e: 'AQAB',
          kid: 'rsa-1',
          alg: 'RS256',
        },
      ],
    },
    allowedAlgorithms: ['RS256', 'ES256'],
    maxAssertionTtlSeconds: 300,
    status: 'active',
    updatedAt: new Date('2026-09-22T12:34:56.000Z'),
    revision: '3',
    ...overrides,
  };
}

describe('Organization identity configuration HTTP flow', () => {
  let app: NestFastifyApplication;
  let configs: jest.Mocked<OrganizationIdentityConfigRepositoryPort>;
  const admission = new OrganizationAdmissionHarness();
  let now = 0;
  const limiter = new LimiterFake(() => now);

  let result: StoredOrganizationIdentityConfig | null = config();
  let auditWrites = 0;
  let refusePrecondition = false;

  beforeAll(async () => {
    configs = {
      findActiveByOrganizationId: jest.fn(
        async (_organizationId: string) => null,
      ),
      findByOrganizationId: jest.fn(async (_organizationId: string) => result),
      saveForOwner: jest.fn(
        async (input: SaveOrganizationIdentityConfigInput) => {
          if (refusePrecondition) {
            return { kind: 'precondition_failed' as const };
          }
          const next = config({
            issuer: input.issuer,
            jwksUrl: input.jwksUrl,
            publicKeysJwks: input.publicKeysJwks,
            allowedAlgorithms: input.allowedAlgorithms,
            maxAssertionTtlSeconds: input.maxAssertionTtlSeconds,
            status: result?.status ?? 'active',
            updatedAt: new Date('2026-09-24T12:34:56.000Z'),
            revision: '4',
          });
          const unchanged =
            result !== null &&
            result.issuer === next.issuer &&
            result.jwksUrl === next.jwksUrl &&
            JSON.stringify(result.publicKeysJwks) ===
              JSON.stringify(next.publicKeysJwks) &&
            JSON.stringify(result.allowedAlgorithms) ===
              JSON.stringify(next.allowedAlgorithms) &&
            result.maxAssertionTtlSeconds === next.maxAssertionTtlSeconds;
          if (!unchanged) {
            auditWrites += 1;
          }
          result = next;
          return {
            kind: unchanged ? ('unchanged' as const) : ('saved' as const),
            config: next,
          };
        },
      ),
    };

    const moduleBuilder = Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(AUTH_RATE_LIMITER)
      .useValue(limiter)
      .overrideProvider(ORGANIZATION_IDENTITY_CONFIG_REPOSITORY)
      .useValue(configs)
      .overrideProvider(JWKS_KEY_PROVIDER)
      .useValue({
        resolve: async () => ({ keys: [] }),
        validateRemote,
      })
      .overrideProvider(JWKS_CACHE)
      .useValue({
        getJwks: async () => undefined,
        setJwks: async () => undefined,
        deleteJwks: purgeJwks,
        tryAcquireRefresh: async () => ({ acquired: true, available: true }),
      });

    applyOrganizationAdmissionModuleOverrides(moduleBuilder, admission);
    const moduleRef = await moduleBuilder.compile();
    app = await initOrganizationTestApp(moduleRef, { requestId: REQUEST_ID });
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(() => {
    now += 15 * 60_000;
    result = config();
    admission.reset();
    auditWrites = 0;
    refusePrecondition = false;
    purgeJwks.mockReset().mockResolvedValue(undefined);
    validateRemote.mockReset().mockResolvedValue({ keys: [] });
    jest.clearAllMocks();
  });

  function read(
    headers: Record<string, string> = {
      authorization: 'Bearer valid.token.value',
    },
    url = IDENTITY_CONFIG_URL,
  ) {
    return app.inject({ method: 'GET', url, headers });
  }

  function set(
    payload: Record<string, unknown>,
    headers: Record<string, string> = {
      authorization: 'Bearer valid.token.value',
    },
    url = IDENTITY_CONFIG_URL,
  ) {
    return app.inject({
      method: 'PUT',
      url,
      headers,
      payload,
    });
  }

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
        expect((await set(payload)).statusCode).toBe(400);
      }

      const response = await set({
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
      expect(validateRemote).not.toHaveBeenCalled();
      const saveCallCount = configs.saveForOwner.mock.calls.length;
      expect(saveCallCount).toBe(0);
    },
  );

  it('shares exactly ten save attempts across Organizations and resets the window', async () => {
    const payload = {
      issuer: 'https://acme.edu',
      jwks_url: 'https://acme.edu/keys',
    };
    for (let attempt = 0; attempt < 10; attempt += 1) {
      const url = `/v1/organizations/org_${attempt}/identity-config`;
      expect((await set(payload, undefined, url)).statusCode).toBe(200);
    }

    expect((await set(payload)).statusCode).toBe(429);
    expect(validateRemote).toHaveBeenCalledTimes(10);
    now += 15 * 60_000;
    expect((await set(payload)).statusCode).toBe(200);
  });

  it('counts authorization denials and invalid path or precondition attempts', async () => {
    const payload = {
      issuer: 'https://acme.edu',
      jwks_url: 'https://acme.edu/keys',
    };
    admission.callerRole = 'member';
    expect((await set(payload)).statusCode).toBe(403);
    admission.callerRole = 'owner';
    expect(
      (
        await set(
          payload,
          undefined,
          '/v1/organizations/invalid/identity-config',
        )
      ).statusCode,
    ).toBe(400);
    for (let attempt = 0; attempt < 8; attempt += 1) {
      expect(
        (
          await set(payload, {
            authorization: 'Bearer valid.token.value',
            'if-match': 'invalid',
          })
        ).statusCode,
      ).toBe(400);
    }

    expect((await set(payload)).statusCode).toBe(429);
    expect(validateRemote).not.toHaveBeenCalled();
  });

  it('does not charge the save budget for rejected credentials or reads', async () => {
    const payload = {
      issuer: 'https://acme.edu',
      jwks_url: 'https://acme.edu/keys',
    };
    for (let attempt = 0; attempt < 11; attempt += 1) {
      expect(
        (await set(payload, { authorization: 'Bearer invalid.token.value' }))
          .statusCode,
      ).toBe(401);
      expect((await read()).statusCode).toBe(200);
    }
    for (let attempt = 0; attempt < 10; attempt += 1) {
      expect((await set(payload)).statusCode).toBe(200);
    }
    expect((await set(payload)).statusCode).toBe(429);
  });

  it('creates an identity configuration through the owner Bearer route', async () => {
    const response = await set({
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
        public_keys_jwks: { keys: [{ kty: 'RSA', n: 'AQAB', e: 'AQAB' }] },
      },
    ],
    [
      'private key material',
      {
        issuer: 'https://acme.edu',
        public_keys_jwks: {
          keys: [{ kty: 'RSA', n: 'AQAB', e: 'AQAB', d: 'private-material' }],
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
      const response = await set(payload);

      expect(response.statusCode).toBe(400);
      expectErrorCode(
        response,
        _label === 'private key material' || _label === 'invalid inline JWKS'
          ? 'IDENTITY_JWKS_INVALID'
          : 'INVALID_REQUEST',
      );
      expect(configs.saveForOwner.mock.calls).toHaveLength(0);
      expect(purgeJwks).not.toHaveBeenCalled();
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
      validateRemote.mockRejectedValueOnce(
        new AppError({
          code: 'IDENTITY_JWKS_SOURCE_UNAVAILABLE',
          message: 'JWKS source is unavailable',
          retryable,
        }),
      );

      const response = await set({
        issuer: 'https://acme.edu',
        jwks_url: 'https://acme.edu/keys',
      });

      expect(response.statusCode).toBe(503);
      expectError(response, {
        code: 'IDENTITY_JWKS_SOURCE_UNAVAILABLE',
        message: 'JWKS source is unavailable',
        retryable,
      });
      expect(configs.saveForOwner.mock.calls).toHaveLength(0);
    },
  );

  it('rejects invalid public key material with the stable JWKS error', async () => {
    const response = await set({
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
    expect(configs.saveForOwner.mock.calls).toHaveLength(0);
  });

  it('classifies a non-HTTPS source as unsafe before fetching', async () => {
    const response = await set({
      issuer: 'https://acme.edu',
      jwks_url: 'http://id.acme.edu/keys',
    });

    expect(response.statusCode).toBe(400);
    expectError(response, {
      code: 'IDENTITY_JWKS_URL_UNSAFE',
      retryable: false,
    });
    expect(validateRemote).not.toHaveBeenCalled();
  });

  it('classifies a valid HTTP response with unsupported JWKS as invalid', async () => {
    validateRemote.mockRejectedValueOnce(
      new AppError({
        code: 'IDENTITY_JWKS_INVALID',
        message: 'Public JWKS is invalid',
        retryable: false,
      }),
    );

    const response = await set({
      issuer: 'https://acme.edu',
      jwks_url: 'https://acme.edu/keys',
    });

    expect(response.statusCode).toBe(400);
    expectError(response, {
      code: 'IDENTITY_JWKS_INVALID',
      retryable: false,
    });
    expect(configs.saveForOwner.mock.calls).toHaveLength(0);
  });

  it.each([
    ['blocked private destination', 'https://10.0.0.8/keys'],
    ['rejected redirect', 'https://acme.edu/redirect'],
  ])('returns the safe unsafe-URL error for a %s', async (_reason, url) => {
    validateRemote.mockRejectedValueOnce(
      new AppError({
        code: 'IDENTITY_JWKS_URL_UNSAFE',
        message: 'JWKS URL is not safe',
        retryable: false,
      }),
    );

    const response = await set({ issuer: 'https://acme.edu', jwks_url: url });

    expect(response.statusCode).toBe(400);
    expectError(response, {
      code: 'IDENTITY_JWKS_URL_UNSAFE',
      message: 'JWKS URL is not safe',
      retryable: false,
    });
    expect(response.payload).not.toContain('10.0.0.8');
    expect(response.payload).not.toContain('acme.edu');
    expect(configs.saveForOwner.mock.calls).toHaveLength(0);
  });

  it.each<[string, () => void]>([
    ['admin', () => (admission.callerRole = 'admin')],
    ['member', () => (admission.callerRole = 'member')],
    ['disabled owner', () => (admission.callerStatus = 'disabled')],
    ['non-member', () => (admission.callerMembershipExists = false)],
    [
      'owner of a suspended Organization',
      () => (admission.organizationStatus = 'suspended'),
    ],
  ])(
    'gives a %s the same denial before URL validation or persistence',
    async (_label, arrange) => {
      arrange();

      const response = await set({
        issuer: 'https://acme.edu',
        jwks_url: 'https://acme.edu/keys',
      });

      expect(response.statusCode).toBe(403);
      expectError(response, {
        code: 'FORBIDDEN',
        message: 'Organization identity configuration access is forbidden',
      });
      expect(validateRemote).not.toHaveBeenCalled();
      expect(configs.saveForOwner.mock.calls).toHaveLength(0);
      expect(purgeJwks).not.toHaveBeenCalled();
    },
  );

  it.each([
    ['missing', {}],
    ['invalid', { authorization: 'Bearer invalid.token.value' }],
  ])('rejects %s PUT Bearer credentials', async (_label, headers) => {
    const response = await set(
      {
        issuer: 'https://acme.edu',
        public_keys_jwks: {
          keys: [{ kty: 'RSA', n: 'AQAB', e: 'AQAB' }],
        },
      },
      headers,
    );

    expect(response.statusCode).toBe(401);
    expect(configs.saveForOwner.mock.calls).toHaveLength(0);
  });

  it('maps an issuer already used by another Organization to a safe conflict', async () => {
    configs.saveForOwner.mockRejectedValueOnce(
      new AppError({
        code: 'ORGANIZATION_IDENTITY_ISSUER_CONFLICT',
        message: 'Identity configuration conflicts with existing state',
        retryable: false,
      }),
    );

    const response = await set({
      issuer: 'https://other.edu',
      jwks_url: 'https://other.edu/jwks.json',
    });

    expect(response.statusCode).toBe(409);
    expectErrorCode(response, 'ORGANIZATION_IDENTITY_ISSUER_CONFLICT');
    expect(JSON.stringify(response.json<unknown>())).not.toContain(
      'another Organization',
    );
    expect(purgeJwks).not.toHaveBeenCalled();
  });

  it('retries cache purge after a durable save without duplicating its audit event', async () => {
    purgeJwks.mockRejectedValueOnce(new Error('Redis host and password'));
    const payload = {
      issuer: 'https://acme.edu',
      jwks_url: 'https://acme.edu/jwks.json',
    };

    const failed = await set(payload);
    const retried = await set(payload);

    expect(failed.statusCode).toBe(503);
    expectError(failed, {
      code: 'IDENTITY_CONFIG_CACHE_UNAVAILABLE',
      retryable: true,
    });
    expect(JSON.stringify(failed.json<unknown>())).not.toContain('Redis host');
    expect(retried.statusCode).toBe(200);
    expect(purgeJwks).toHaveBeenCalledTimes(2);
    expect(configs.saveForOwner.mock.calls).toHaveLength(2);
    expect(auditWrites).toBe(1);
  });

  it('preserves a disabled status when an owner replaces the configuration', async () => {
    result = config({ status: 'disabled' });

    const response = await set({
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
    const response = await read();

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
              n: 'AQAB',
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
    result = config({ status: 'disabled' });

    const response = await read();

    expect(response.statusCode).toBe(200);
    expect(identityConfigBody(response).data).toMatchObject({
      configured: true,
      status: 'disabled',
    });
  });

  it('returns null for the unused key source', async () => {
    result = config({ publicKeysJwks: null });

    const response = await read();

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
    result = null;

    const response = await read();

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
    ['an admin', () => (admission.callerRole = 'admin')],
    ['a member', () => (admission.callerRole = 'member')],
    ['a disabled owner', () => (admission.callerStatus = 'disabled')],
    ['a non-member', () => (admission.callerMembershipExists = false)],
    [
      'an owner of a suspended Organization',
      () => (admission.organizationStatus = 'suspended'),
    ],
  ])(
    'gives %s the same denial without reading configuration',
    async (_label, arrange) => {
      arrange();

      const response = await read();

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
      expect(configs.findByOrganizationId.mock.calls).toHaveLength(0);
    },
  );

  it.each([
    ['missing', {}],
    ['invalid', { authorization: 'Bearer invalid.token.value' }],
  ])('rejects %s Bearer credentials', async (_label, headers) => {
    const response = await read(headers);

    expect(response.statusCode).toBe(401);
    expect(configs.findByOrganizationId.mock.calls).toHaveLength(0);
  });

  it('scopes membership and configuration reads to the path Organization', async () => {
    const response = await read(
      { authorization: 'Bearer valid.token.value' },
      '/v1/organizations/org_other/identity-config',
    );

    expect(response.statusCode).toBe(200);
    expect(admission.membership.resolveMembership.mock.calls).toContainEqual([
      expect.objectContaining({ organizationId: 'org_other', userId: USER_ID }),
    ]);
    expect(configs.findByOrganizationId.mock.calls).toContainEqual([
      'org_other',
    ]);
  });

  it('returns public JWK fields without private key members', async () => {
    const response = await read();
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
      const response = await read();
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

  describe('preconditions on the owner write (ADR-0132)', () => {
    const OWNER_HEADERS = { authorization: 'Bearer valid.token.value' };
    const BODY = {
      issuer: 'https://acme.edu',
      jwks_url: 'https://acme.edu/jwks.json',
    };

    function lastSaveInput(): SaveOrganizationIdentityConfigInput {
      const input = configs.saveForOwner.mock.calls.at(-1)?.[0];
      if (input === undefined) {
        throw new Error('saveForOwner was not called');
      }
      return input;
    }

    it('returns the revision as a strong ETag on a read', async () => {
      const response = await read();

      expect(response.statusCode).toBe(200);
      expect(response.headers.etag).toBe('"3"');
    });

    it('sends no ETag when nothing is configured', async () => {
      result = null;

      const response = await read();

      expect(response.statusCode).toBe(200);
      expect(response.headers.etag).toBeUndefined();
    });

    it('returns the new revision as the ETag of a write', async () => {
      const response = await set(BODY);

      expect(response.statusCode).toBe(200);
      expect(response.headers.etag).toBe('"4"');
    });

    it('keeps a write without a precondition unconditional', async () => {
      await set(BODY);

      expect(lastSaveInput()).not.toHaveProperty('precondition');
    });

    it('passes If-Match to the write as the revision it was based on', async () => {
      const response = await set(BODY, { ...OWNER_HEADERS, 'if-match': '"3"' });

      expect(response.statusCode).toBe(200);
      expect(lastSaveInput().precondition).toEqual({
        kind: 'revision',
        revision: '3',
      });
    });

    it('passes If-None-Match: * to the write as create-only', async () => {
      await set(BODY, { ...OWNER_HEADERS, 'if-none-match': '*' });

      expect(lastSaveInput().precondition).toEqual({ kind: 'absent' });
    });

    it('answers 412 PRECONDITION_FAILED for a stale revision and leaves the JWKS cache alone', async () => {
      refusePrecondition = true;

      const response = await set(BODY, { ...OWNER_HEADERS, 'if-match': '"2"' });

      expect(response.statusCode).toBe(412);
      expectError(response, {
        code: 'PRECONDITION_FAILED',
        retryable: false,
      });
      expect(purgeJwks).not.toHaveBeenCalled();
      expect(response.headers.etag).toBeUndefined();
    });

    it.each([
      ['if-match', '3'],
      ['if-match', 'W/"3"'],
      ['if-match', '*'],
      ['if-none-match', '"3"'],
    ])(
      'answers 400 INVALID_REQUEST for %s: %s before it writes',
      async (name, value) => {
        const response = await set(BODY, { ...OWNER_HEADERS, [name]: value });

        expect(response.statusCode).toBe(400);
        expectErrorCode(response, 'INVALID_REQUEST');
        expect(configs.saveForOwner.mock.calls).toHaveLength(0);
      },
    );

    it('answers 400 when both preconditions are sent', async () => {
      const response = await set(BODY, {
        ...OWNER_HEADERS,
        'if-match': '"3"',
        'if-none-match': '*',
      });

      expect(response.statusCode).toBe(400);
      expect(configs.saveForOwner.mock.calls).toHaveLength(0);
    });

    it('does not let a stale revision tell a non-owner anything', async () => {
      admission.callerRole = 'admin';
      refusePrecondition = true;

      const response = await set(BODY, { ...OWNER_HEADERS, 'if-match': '"1"' });

      expect(response.statusCode).toBe(403);
      expect(configs.saveForOwner.mock.calls).toHaveLength(0);
    });
  });
});
