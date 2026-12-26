import { Readable } from 'node:stream';
import { AppError } from '@/common/errors/app-error';
import { RATE_LIMITER } from '@/modules/gateway/admission/application/rate-limiter.port';
import { RateLimitGuard } from '@/modules/gateway/admission/presentation/rate-limit.guard';
import type { AuthenticatedApiKey } from '@/modules/identity/api-keys/application/authentication/api-key-authenticator.port';
import { ApiKeyGuard } from '@/modules/identity/api-keys/presentation/guards/api-key.guard';
import { REQUEST_ENVIRONMENT_CONFIG } from '@/modules/identity/shared/application/request-environment-config.port';
import type { AuthenticatedRequest } from '@/modules/identity/shared/presentation/user-identity/authenticated-request';
import { UserIdentityGuard } from '@/modules/identity/shared/presentation/user-identity/user-identity.guard';
import type { WritingEmbedSession } from '@/modules/writing/grading/application/embed-session/writing-embed-session.port';
import { WritingEmbedSessions } from '@/modules/writing/grading/application/embed-session/writing-embed-sessions';
import { WRITING_EMBED_BUNDLE_STORAGE } from '@/modules/writing/grading/application/writing-embed-bundle.port';
import { WRITING_EMBED_CONFIG_REPOSITORY } from '@/modules/writing/grading/application/writing-embed-config.port';
import type { WritingEmbedConfig } from '@/modules/writing/grading/domain/writing-embed-config';
import { WritingEmbedSessionController } from '@/modules/writing/grading/presentation/writing-embed-session.controller';
import { WritingEmbedSessionGuard } from '@/modules/writing/grading/presentation/writing-embed-session.guard';
import { WritingEmbedSessionsController } from '@/modules/writing/grading/presentation/writing-embed-sessions.controller';
import { WritingEmbedController } from '@/modules/writing/grading/presentation/writing-embed.controller';
import type { ExecutionContext } from '@nestjs/common';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import { bootTestHttpApplication } from '../../../../../test/support/http/register-test-http-application';
import { useTestRuntimeConfiguration } from '../../../../../test/support/runtime/test-runtime-configuration';

const token = 'a'.repeat(43);
const session: WritingEmbedSession = {
  environment: 'sandbox',
  organizationId: 'org_embed_http',
  endUserId: 'learner_embed_http',
  tokenHash: 'ab'.repeat(32),
  apiKeyHash: 'cd'.repeat(32),
  exerciseId: '11111111-1111-4111-8111-111111111111',
  embedId: 'embed_http',
  parentOrigin: 'https://parent.example',
  expiresAt: new Date(Date.now() + 60_000),
};
const embed: WritingEmbedConfig = {
  embedId: session.embedId,
  organizationId: session.organizationId,
  environment: 'sandbox',
  origins: [session.parentOrigin],
};
const key: AuthenticatedApiKey = {
  organizationId: session.organizationId,
  apiKeyId: 'key_embed_http',
  environment: 'sandbox',
  scopes: ['writing.exercise'],
  rateLimitRpm: 100,
  sandboxRateLimitRpm: 100,
  maxConcurrent: 1,
  monthlyRequestQuota: null,
  hardStopOnQuota: false,
  allowedEnvironments: ['sandbox'],
};

function httpConfig(enabled: boolean) {
  return useTestRuntimeConfiguration({
    NODE_ENV: 'test',
    AIHUB_RUNTIME_DATABASE_SCOPE: 'sandbox',
    AIHUB_SANDBOX_HOST: 'sandbox.test',
    AIHUB_WRITING_EMBED_SESSIONS_ENABLED: String(enabled),
  });
}

function contextFor(request: Record<string, unknown>): ExecutionContext {
  return {
    switchToHttp: () => ({
      getRequest: () => request,
      getResponse: () => ({ header: jest.fn() }),
    }),
  } as unknown as ExecutionContext;
}

function guardHarness(
  overrides: {
    enabled?: boolean;
    found?: WritingEmbedSession | null;
    keyError?: AppError;
    authenticatedKey?: AuthenticatedApiKey;
    origins?: readonly string[];
    fenced?: boolean;
    rateDecisions?: readonly {
      allowed: boolean;
      retryAfterMs?: number;
    }[];
  } = {},
) {
  const found =
    overrides.found === null ? undefined : (overrides.found ?? session);
  const configs = {
    findByEmbedId: jest.fn(async () =>
      found === undefined
        ? undefined
        : { ...embed, origins: overrides.origins ?? embed.origins },
    ),
  };
  const sessions = {
    find: jest.fn(async () => found),
    learnerView: jest.fn(async () => ({
      exercise: {
        meta: { type: 'gap_filling', exercise_id: session.exerciseId },
        exercise: [],
      },
      attempts: [],
    })),
    unauthorizedSession: () =>
      new AppError({
        code: 'UNAUTHORIZED',
        message: 'Writing embed session is unavailable',
        retryable: false,
      }),
  };
  const authenticator = {
    authenticateByHash: jest.fn(async () => {
      if (overrides.keyError !== undefined) throw overrides.keyError;
      return overrides.authenticatedKey ?? key;
    }),
  };
  const fence = { isFenced: jest.fn(async () => overrides.fenced ?? false) };
  const decisions = [
    ...(overrides.rateDecisions ?? [{ allowed: true }, { allowed: true }]),
  ];
  const limiter = {
    consume: jest.fn(async () => decisions.shift() ?? { allowed: true }),
  };
  const guard = new WritingEmbedSessionGuard(
    sessions as never,
    authenticator as never,
    configs as never,
    fence,
    limiter,
    httpConfig(overrides.enabled ?? true),
  );
  const request = {
    headers: { authorization: `Bearer ${token}` },
    ip: '127.0.0.1',
  };
  return { guard, request, sessions, authenticator, configs, fence, limiter };
}

describe('Writing embed session route and guard', () => {
  it('creates through the authenticated request context and does not reread x-api-key', async () => {
    const service = {
      create: jest.fn(async () => ({
        iframe_url: `https://sandbox.aihubproduction.com/embed/writing-micro/v1/#token=${token}`,
        exercise_id: session.exerciseId,
        expires_at: session.expiresAt.toISOString(),
      })),
    };
    const apiKeyGuard = {
      canActivate(context: ExecutionContext) {
        const request = context
          .switchToHttp()
          .getRequest<AuthenticatedRequest>();
        request.aihubAuth = key;
        request.aihubApiKeyHash = session.apiKeyHash;
        return true;
      },
    };
    const identityGuard = {
      canActivate(context: ExecutionContext) {
        context
          .switchToHttp()
          .getRequest<AuthenticatedRequest>().aihubIdentity = {
          userId: session.endUserId,
          organizationId: session.organizationId,
          scopes: [],
          mode: 'declared_id',
        };
        return true;
      },
    };
    const moduleBuilder = Test.createTestingModule({
      controllers: [WritingEmbedSessionsController],
      providers: [{ provide: WritingEmbedSessions, useValue: service }],
    })
      .overrideGuard(ApiKeyGuard)
      .useValue(apiKeyGuard)
      .overrideGuard(UserIdentityGuard)
      .useValue(identityGuard)
      .overrideGuard(RateLimitGuard)
      .useValue({ canActivate: () => true });
    const moduleRef = await moduleBuilder.compile();
    const app = await bootTestHttpApplication(moduleRef);
    try {
      const response = await app.inject({
        method: 'POST',
        url: '/v2/ielts/writing/embed-sessions',
        headers: { 'x-api-key': 'raw-key-is-not-the-auth-context' },
        payload: { exercise_id: session.exerciseId },
      });
      expect(response.statusCode).toBe(201);
      expect(service.create).toHaveBeenCalledWith({
        owner: {
          environment: 'sandbox',
          organizationId: session.organizationId,
          endUserId: session.endUserId,
        },
        apiKeyHash: session.apiKeyHash,
        exerciseId: session.exerciseId,
      });
    } finally {
      await app.close();
    }
  });

  it('serves the exact session route before the public wildcard asset route', async () => {
    const configuration = httpConfig(true);
    const bundle = {
      open: jest.fn(async () => ({ body: Readable.from(['asset']) })),
    };
    const learnerView = {
      exercise: {
        meta: { type: 'gap_filling', exercise_id: session.exerciseId },
        exercise: [],
      },
      attempts: [],
    };
    const service = {
      learnerView: jest.fn(async () => learnerView),
      unauthorizedSession: () =>
        new AppError({
          code: 'UNAUTHORIZED',
          message: 'Writing embed session is unavailable',
          retryable: false,
        }),
    };
    const guardOrder: string[] = [];
    const organizationLimiter = {
      consume: jest.fn(async () => {
        guardOrder.push('organization');
        return {
          allowed: true,
          standing: {
            limit: key.rateLimitRpm,
            remaining: 99,
            resetInMs: 1_000,
          },
        };
      }),
    };
    const sessionRouteGuard = {
      canActivate(context: ExecutionContext) {
        guardOrder.push('session');
        const request = context
          .switchToHttp()
          .getRequest<AuthenticatedRequest>();
        request.aihubAuth = key;
        request.aihubWritingEmbedSession = session;
        return true;
      },
    };
    const moduleBuilder = Test.createTestingModule({
      controllers: [WritingEmbedController, WritingEmbedSessionController],
      providers: [
        { provide: REQUEST_ENVIRONMENT_CONFIG, useValue: configuration },
        { provide: WRITING_EMBED_BUNDLE_STORAGE, useValue: bundle },
        { provide: RATE_LIMITER, useValue: organizationLimiter },
        RateLimitGuard,
        {
          provide: WRITING_EMBED_CONFIG_REPOSITORY,
          useValue: { findByEmbedId: jest.fn(async () => embed) },
        },
        { provide: WritingEmbedSessions, useValue: service },
      ],
    })
      .overrideGuard(WritingEmbedSessionGuard)
      .useValue(sessionRouteGuard);
    const moduleRef = await moduleBuilder.compile();
    let app: NestFastifyApplication | undefined;
    try {
      app = await bootTestHttpApplication(moduleRef);
      const response = await app.inject({
        method: 'GET',
        url: '/embed/writing-micro/v1/session/exercise',
        headers: { authorization: `Bearer ${token}` },
      });
      expect(response.statusCode).toBe(200);
      expect(response.headers['cache-control']).toBe('no-store');
      expect(response.body).toContain(`"exercise_id":"${session.exerciseId}"`);
      expect(service.learnerView).toHaveBeenCalledWith(session);
      expect(bundle.open).not.toHaveBeenCalled();
      expect(guardOrder).toEqual(['session', 'organization']);
      expect(organizationLimiter.consume).toHaveBeenCalledWith({
        organizationId: session.organizationId,
        apiKeyId: key.apiKeyId,
        rateLimitRpm: key.rateLimitRpm,
        sandboxRateLimitRpm: key.sandboxRateLimitRpm,
      });
    } finally {
      await app?.close();
    }
  });

  it('relaxes CSP and keeps no-transform only when mode=session and the tier is enabled', async () => {
    async function entry(enabled: boolean, mode: string | undefined) {
      const configuration = httpConfig(enabled);
      const moduleRef = await Test.createTestingModule({
        controllers: [WritingEmbedController],
        providers: [
          { provide: REQUEST_ENVIRONMENT_CONFIG, useValue: configuration },
          {
            provide: WRITING_EMBED_CONFIG_REPOSITORY,
            useValue: { findByEmbedId: jest.fn(async () => embed) },
          },
          {
            provide: WRITING_EMBED_BUNDLE_STORAGE,
            useValue: {
              open: jest.fn(async () => ({
                body: Readable.from(['<html>same</html>']),
              })),
            },
          },
        ],
      }).compile();
      const app = await bootTestHttpApplication(moduleRef);
      try {
        const query = new URLSearchParams({
          e: embed.embedId,
          parent: embed.origins[0]!,
          ...(mode === undefined ? {} : { mode }),
        });
        return await app.inject({
          method: 'GET',
          url: `/embed/writing-micro/v1?${query.toString()}`,
          headers: { host: 'sandbox.test' },
        });
      } finally {
        await app.close();
      }
    }
    const enabled = await entry(true, 'session');
    expect(enabled.headers['content-security-policy']).toContain(
      "connect-src 'self'",
    );
    expect(enabled.headers['cache-control']).toBe('no-store, no-transform');
    const disabled = await entry(false, 'session');
    const unknown = await entry(true, 'unknown');
    const legacy = await entry(true, undefined);
    for (const response of [disabled, unknown, legacy]) {
      expect(response.headers['content-security-policy']).toContain(
        "connect-src 'none'",
      );
      expect(response.headers['cache-control']).toBe('no-store');
      expect(response.body).toBe(legacy.body);
    }
  });

  it.each([
    ['missing token', { headers: {} }, undefined],
    [
      'malformed token',
      { headers: { authorization: 'Bearer bad' } },
      undefined,
    ],
    ['unknown token', { headers: { authorization: `Bearer ${token}` } }, null],
  ])('returns one 401 for %s', async (_case, headers, found) => {
    const harness = guardHarness(found === null ? { found: null } : {});
    const request = { ...harness.request, headers };
    await expect(
      harness.guard.canActivate(contextFor(request)),
    ).rejects.toMatchObject({
      code: 'UNAUTHORIZED',
      message: 'Writing embed session is unavailable',
    });
  });

  it.each([
    ['expired session', { found: { ...session, expiresAt: new Date(0) } }],
    [
      'revoked creating key',
      {
        keyError: new AppError({
          code: 'UNAUTHORIZED',
          message: 'Authentication is required',
          retryable: false,
        }),
      },
    ],
    ['removed origin', { origins: [] }],
    ['erasure fence', { fenced: true }],
    [
      'suspended creating Organization',
      {
        keyError: new AppError({
          code: 'FORBIDDEN',
          message: 'Organization is not active',
          retryable: false,
        }),
      },
    ],
    [
      'creating key moved to another Organization',
      { authenticatedKey: { ...key, organizationId: 'org_other' } },
    ],
    [
      'creating key lost writing.exercise scope',
      { authenticatedKey: { ...key, scopes: [] } },
    ],
  ])('returns one 401 for %s', async (_case, overrides) => {
    const harness = guardHarness(overrides);
    await expect(
      harness.guard.canActivate(contextFor(harness.request)),
    ).rejects.toMatchObject({
      code: 'UNAUTHORIZED',
      message: 'Writing embed session is unavailable',
    });
  });

  it('refuses an off tier, uses only Authorization, reauthenticates the key hash, then spends the session limit', async () => {
    const off = guardHarness({ enabled: false });
    await expect(
      off.guard.canActivate(contextFor(off.request)),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(off.sessions.find).not.toHaveBeenCalled();

    const queryOnly = guardHarness();
    await expect(
      queryOnly.guard.canActivate(
        contextFor({ headers: {}, query: { token } }),
      ),
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
    expect(queryOnly.sessions.find).not.toHaveBeenCalled();

    const harness = guardHarness();
    await expect(
      harness.guard.canActivate(contextFor(harness.request)),
    ).resolves.toBe(true);
    expect(harness.authenticator.authenticateByHash).toHaveBeenCalledWith({
      hash: session.apiKeyHash,
      environment: 'sandbox',
      clientIp: '127.0.0.1',
    });
    expect(harness.limiter.consume).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        organizationId: `writing-embed-session:${session.tokenHash}`,
        rateLimitRpm: 30,
      }),
    );
    expect(harness.limiter.consume).toHaveBeenCalledTimes(1);
  });

  it('reports the session limit Retry-After before the Organization guard can run', async () => {
    const harness = guardHarness({
      rateDecisions: [{ allowed: false, retryAfterMs: 5_000 }],
    });
    await expect(
      harness.guard.canActivate(contextFor(harness.request)),
    ).rejects.toMatchObject({ code: 'RATE_LIMITED', retryAfterMs: 5_000 });
    expect(harness.limiter.consume).toHaveBeenCalledTimes(1);
  });
});
