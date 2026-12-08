import {
  FastifyAdapter,
  type NestFastifyApplication,
} from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import { Type } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';
import { SignJWT, exportJWK, generateKeyPair } from 'jose';

import { AppModule } from '@/app.module';
import { AppError } from '@/common/errors/app-error';
import { registerRequestLifecycle } from '@/common/http/hooks/request-lifecycle.hook';
import type { RequestContext } from '@/common/request-context/request-context';
import { generateRequestId } from '@/common/request-context/request-id';
import { CONCURRENCY_LIMITER } from '@/modules/gateway/admission/application/concurrency-limiter.port';
import { GRADED_ADMISSION } from '@/modules/gateway/admission/application/graded-admission.port';
import {
  type DispatchResult,
  OPERATION_DISPATCHER,
  type OperationDispatcherPort,
} from '@/modules/gateway/dispatch/application/dispatcher/operation-dispatcher.port';
import {
  IDEMPOTENCY_SERVICE,
  type IdempotencyExecution,
  type IdempotencyExecutionInput,
  type IdempotencyReplayDecoder,
  type IdempotencyServicePort,
  type IdempotencyWork,
} from '@/modules/idempotency/application/idempotency-service.port';
import {
  API_KEY_AUTHENTICATOR,
  type ApiKeyAuthenticatorPort,
  type AuthenticatedApiKey,
} from '@/modules/identity/api-keys/application/authentication/api-key-authenticator.port';
import {
  ORGANIZATION_IDENTITY_CONFIG_REPOSITORY,
  type OrganizationIdentityConfig,
} from '@/modules/identity/organization-identity-configuration/application/organization-identity-config-repository.port';
import {
  JWKS_KEY_PROVIDER,
  type JwksKeyProviderPort,
} from '@/modules/identity/user-assertions/application/jwks-key-provider.port';
import { USER_ASSERTION_REPLAY_MARKER } from '@/modules/identity/user-assertions/application/user-assertion-replay-marker.port';
import { useTestRuntimeConfiguration } from '../../../../../test/support/runtime/test-runtime-configuration';

const RequestIdEnvelopeSchema = Type.Object({
  error: Type.Object({ request_id: Type.String({ pattern: '^req_' }) }),
});

const authenticatedApiKey: AuthenticatedApiKey = {
  organizationId: 'org_acme',
  apiKeyId: 'ak_backend',
  environment: 'development',
  scopes: ['writing.grade'],
  rateLimitRpm: 600,
  maxConcurrent: 20,
  monthlyRequestQuota: null,
  hardStopOnQuota: false,
  allowedEnvironments: ['production'],
};

const gradePayload = {
  question: 'Describe the chart.',
  chart_type: 'Bar Chart',
  essay: 'The chart shows a clear trend.',
  image_url: 'https://example.com/chart.png',
};

describe('Writing user identity HTTP flow', () => {
  const replayMarker = {
    currentTimeSeconds: async () => Math.floor(Date.now() / 1_000),
    reserve: async () => true,
  };
  let app: NestFastifyApplication;
  let privateKey: unknown;
  let publicJwk: Record<string, unknown>;
  let capturedContext: RequestContext | undefined;
  let identityConfig: OrganizationIdentityConfig;
  let identityConfigMissing = false;
  let providerUnavailable = false;
  let configStoreDown = false;
  let environment = authenticatedApiKey.environment;

  const configRepository = {
    findActiveByOrganizationId: async () => {
      if (configStoreDown) {
        throw new Error('connection refused');
      }

      return identityConfigMissing ? null : identityConfig;
    },
  };
  const keyProvider: JwksKeyProviderPort = {
    validateRemote: async () => ({ keys: [] }),
    resolve: async () => {
      if (providerUnavailable) {
        throw new AppError({
          code: 'IDENTITY_PROVIDER_UNAVAILABLE',
          message: 'Identity provider is unavailable',
          retryable: true,
        });
      }

      return { keys: [publicJwk] };
    },
  };
  const authenticator: ApiKeyAuthenticatorPort = {
    authenticate: async () => ({ ...authenticatedApiKey, environment }),
  };
  const dispatcher: OperationDispatcherPort = {
    dispatch: async (
      operation: 'writing.task1.grade',
      _input: typeof gradePayload,
      context: RequestContext,
    ): Promise<DispatchResult<unknown>> => {
      capturedContext = context;
      return {
        operation,
        data: {},
        downstreamMs: 0,
      };
    },
  } as unknown as OperationDispatcherPort;
  const idempotencyService: IdempotencyServicePort = {
    async execute<T>(
      _input: IdempotencyExecutionInput,
      work: IdempotencyWork<T>,
      _decodeReplay: IdempotencyReplayDecoder<T>,
    ): Promise<IdempotencyExecution<T>> {
      return {
        result: await work({
          signal: AbortSignal.timeout(60_000),
          deadlineAt: new Date(Date.now() + 60_000),
        }),
        replay: false,
      };
    },
  };

  beforeAll(async () => {
    useTestRuntimeConfiguration({ AIHUB_ALLOW_UNAUTHENTICATED_DEV: 'false' });
    const generated = await generateKeyPair('RS256', { extractable: true });
    privateKey = generated.privateKey;
    publicJwk = {
      ...(await exportJWK(generated.publicKey)),
      alg: 'RS256',
      kid: 'rsa-1',
    };
    identityConfig = {
      organizationId: 'org_acme',
      issuer: 'https://acme.edu',
      jwksUrl: null,
      publicKeysJwks: { keys: [publicJwk] },
      allowedAlgorithms: ['RS256'],
      maxAssertionTtlSeconds: 300,
      status: 'active',
    };

    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(API_KEY_AUTHENTICATOR)
      .useValue(authenticator)
      .overrideProvider(OPERATION_DISPATCHER)
      .useValue(dispatcher)
      .overrideProvider(IDEMPOTENCY_SERVICE)
      .useValue(idempotencyService)
      .overrideProvider(GRADED_ADMISSION)
      .useValue({ consume: async () => ({ stage: 'admitted' }) })
      .overrideProvider(CONCURRENCY_LIMITER)
      .useValue({
        acquire: async () => ({
          allowed: true,
          lease: { release: async () => undefined },
        }),
      })
      .overrideProvider(ORGANIZATION_IDENTITY_CONFIG_REPOSITORY)
      .useValue(configRepository)
      .overrideProvider(JWKS_KEY_PROVIDER)
      .useValue(keyProvider)
      .overrideProvider(USER_ASSERTION_REPLAY_MARKER)
      .useValue(replayMarker)
      .compile();

    app = moduleRef.createNestApplication<NestFastifyApplication>(
      new FastifyAdapter({ genReqId: () => generateRequestId() }),
    );
    const fastify = app.getHttpAdapter().getInstance();
    registerRequestLifecycle(fastify);
    await app.init();
    await fastify.ready();
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(() => {
    environment = authenticatedApiKey.environment;
    capturedContext = undefined;
    identityConfigMissing = false;
    providerUnavailable = false;
    configStoreDown = false;
    identityConfig = {
      ...identityConfig,
      jwksUrl: null,
      publicKeysJwks: { keys: [publicJwk] },
    };
  });

  async function assertion(
    options: {
      readonly issuer?: string;
      readonly expiration?: number;
    } = {},
  ): Promise<string> {
    const now = Math.floor(Date.now() / 1_000);
    return new SignJWT({})
      .setProtectedHeader({ alg: 'RS256', kid: 'rsa-1' })
      .setIssuer(options.issuer ?? identityConfig.issuer)
      .setAudience('aihub')
      .setSubject('user_123')
      .setIssuedAt(now - 10)
      .setExpirationTime(options.expiration ?? now + 100)
      .setJti('jti-http-1')
      .sign(privateKey as never);
  }

  function apiKeyHeaders(identityValue?: string): Record<string, string> {
    return {
      host: 'localhost',
      'x-api-key': 'test-api-key',
      'idempotency-key': 'user-identity-test',
      ...(identityValue === undefined
        ? {}
        : { 'x-user-identity': identityValue }),
    };
  }

  it('returns an AIHUB-generated ID that is stable across retries of a submission', async () => {
    environment = 'production';
    identityConfigMissing = true;
    const send = (key: string) =>
      app.inject({
        method: 'POST',
        url: '/v1/ielts/writing/task1/grade',
        headers: { ...apiKeyHeaders(), 'idempotency-key': key },
        payload: gradePayload,
      });

    const first = await send('submission-1');
    expect(first.statusCode).toBe(200);
    const issued = first.headers['x-user-identity'];
    expect(issued).toEqual(expect.stringMatching(/^guest_/u));
    expect(capturedContext?.userId).toBe(issued);

    const retry = await send('submission-1');
    expect(retry.statusCode).toBe(200);
    expect(retry.headers['x-user-identity']).toBe(issued);
    expect(capturedContext?.userId).toBe(issued);

    const next = await send('submission-2');
    expect(next.statusCode).toBe(200);
    expect(next.headers['x-user-identity']).not.toBe(issued);
  });

  it('still requires an assertion in production when verification is active', async () => {
    environment = 'production';
    const response = await app.inject({
      method: 'POST',
      url: '/v1/ielts/writing/task1/grade',
      headers: apiKeyHeaders(),
      payload: gradePayload,
    });
    expect(response.statusCode).toBe(401);
    expect(response.json<unknown>()).toMatchObject({
      error: { code: 'USER_IDENTITY_REQUIRED' },
    });
    expect(capturedContext).toBeUndefined();
  });

  it('rejects missing Task 1 and Task 2 user identities before dispatch', async () => {
    for (const url of [
      '/v1/ielts/writing/task1/grade',
      '/v1/ielts/writing/task2/grade',
    ]) {
      const response = await app.inject({
        method: 'POST',
        url,
        headers: apiKeyHeaders(),
        payload: gradePayload,
      });

      expect(response.statusCode).toBe(401);
      expect(response.json<unknown>()).toMatchObject({
        error: {
          code: 'USER_IDENTITY_REQUIRED',
          message: 'User identity is required in X-User-Identity',
        },
      });
      expect(capturedContext).toBeUndefined();
    }
  });

  it('treats the retired X-User-Assertion header as a missing user identity', async () => {
    const signed = await assertion();
    const { 'x-user-identity': _unused, ...headers } = apiKeyHeaders(signed);

    const response = await app.inject({
      method: 'POST',
      url: '/v1/ielts/writing/task1/grade',
      headers: { ...headers, 'x-user-assertion': signed },
      payload: gradePayload,
    });

    expect(response.statusCode).toBe(401);
    expect(response.json<unknown>()).toMatchObject({
      error: { code: 'USER_IDENTITY_REQUIRED' },
    });
    expect(response.payload).not.toContain(signed);
    expect(capturedContext).toBeUndefined();
  });

  it.each(['student_456', 'a.b+c@example.com', 'Student@Example.COM'])(
    'grades with Declared User ID %s when the Organization has no identity configuration',
    async (declaredUserId) => {
      identityConfigMissing = true;

      const response = await app.inject({
        method: 'POST',
        url: '/v1/ielts/writing/task1/grade',
        headers: apiKeyHeaders(declaredUserId),
        payload: gradePayload,
      });

      expect(response.statusCode).toBe(200);
      expect(capturedContext).toMatchObject({
        organizationId: 'org_acme',
        userId: declaredUserId,
      });
    },
  );

  it.each([
    ['an internal space', 'student 456'],
    ['a non-ASCII character', 'học_viên_1'],
    ['257 characters', 'x'.repeat(257)],
  ])(
    'rejects a Declared User ID with %s before dispatch',
    async (_name, declaredUserId) => {
      identityConfigMissing = true;

      const response = await app.inject({
        method: 'POST',
        url: '/v1/ielts/writing/task1/grade',
        headers: apiKeyHeaders(declaredUserId),
        payload: gradePayload,
      });

      expect(response.statusCode).toBe(401);
      expect(response.json<unknown>()).toMatchObject({
        error: {
          code: 'INVALID_USER_IDENTITY',
          message:
            'User identity must be 1-256 visible ASCII characters with no spaces',
        },
      });
      expect(capturedContext).toBeUndefined();
    },
  );

  it('rejects a Signed User Assertion sent by an Organization in declared mode', async () => {
    const signed = await assertion();
    // The rejection comes from the 256-character End-User ID rule, not from
    // recognising a JWT, so the fixture must stay longer than that.
    expect(signed.length).toBeGreaterThan(256);
    identityConfigMissing = true;

    const response = await app.inject({
      method: 'POST',
      url: '/v1/ielts/writing/task1/grade',
      headers: apiKeyHeaders(signed),
      payload: gradePayload,
    });

    expect(response.statusCode).toBe(401);
    expect(response.json<unknown>()).toMatchObject({
      error: {
        code: 'INVALID_USER_IDENTITY',
        message:
          'User identity must be 1-256 visible ASCII characters with no spaces',
      },
    });
    expect(response.payload).not.toContain(signed);
    expect(response.payload).not.toContain('test-api-key');
    expect(response.payload).not.toContain(identityConfig.issuer);
    expect(capturedContext).toBeUndefined();
  });

  it('verifies a valid assertion, binds its actor, and keeps it out of the dispatch body', async () => {
    const signed = await assertion();
    const response = await app.inject({
      method: 'POST',
      url: '/v1/ielts/writing/task1/grade',
      headers: apiKeyHeaders(signed),
      payload: gradePayload,
    });

    expect(response.statusCode).toBe(200);
    expect(capturedContext).toMatchObject({
      organizationId: 'org_acme',
      userId: 'user_123',
    });
  });

  it.each([
    ['cross-tenant', { issuer: 'https://other.example' }],
    ['expired', { expiration: Math.floor(Date.now() / 1_000) - 61 }],
  ])('rejects %s assertions without dispatching', async (_name, options) => {
    const response = await app.inject({
      method: 'POST',
      url: '/v1/ielts/writing/task1/grade',
      headers: apiKeyHeaders(await assertion(options)),
      payload: gradePayload,
    });

    expect(response.statusCode).toBe(401);
    expect(response.json<unknown>()).toMatchObject({
      error: {
        code: 'INVALID_USER_IDENTITY',
        message:
          'User identity must be a valid Signed User Assertion for this Organization',
      },
    });
    expect(capturedContext).toBeUndefined();
  });

  it('rejects a Declared User ID when the Organization requires Signed User Assertions', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/v1/ielts/writing/task1/grade',
      headers: apiKeyHeaders('student_456'),
      payload: gradePayload,
    });

    expect(response.statusCode).toBe(401);
    expect(response.json<unknown>()).toMatchObject({
      error: {
        code: 'INVALID_USER_IDENTITY',
        message:
          'User identity must be a valid Signed User Assertion for this Organization',
      },
    });
    expect(capturedContext).toBeUndefined();
  });

  it('returns the provider-unavailable error without exposing provider details', async () => {
    providerUnavailable = true;
    identityConfig = {
      ...identityConfig,
      jwksUrl: 'https://id.acme.edu/.well-known/jwks.json',
      publicKeysJwks: null,
    };

    const response = await app.inject({
      method: 'POST',
      url: '/v1/ielts/writing/task1/grade',
      headers: apiKeyHeaders(await assertion()),
      payload: gradePayload,
    });

    expect(response.statusCode).toBe(503);
    const body = response.json<unknown>();
    expect(body).toMatchObject({
      error: {
        code: 'IDENTITY_PROVIDER_UNAVAILABLE',
        message: 'Identity provider is unavailable',
        retryable: true,
      },
    });
    expect(Value.Check(RequestIdEnvelopeSchema, body)).toBe(true);
    expect(response.payload).not.toContain('provider down');
    expect(capturedContext).toBeUndefined();
  });

  it('reports an identity-configuration store failure as an outage, never as declared mode', async () => {
    configStoreDown = true;

    const response = await app.inject({
      method: 'POST',
      url: '/v1/ielts/writing/task1/grade',
      headers: apiKeyHeaders('student_456'),
      payload: gradePayload,
    });

    expect(response.statusCode).toBe(503);
    expect(response.json<unknown>()).toMatchObject({
      error: { code: 'IDENTITY_PROVIDER_UNAVAILABLE' },
    });
    expect(response.payload).not.toContain('connection refused');
    expect(capturedContext).toBeUndefined();
  });
});
