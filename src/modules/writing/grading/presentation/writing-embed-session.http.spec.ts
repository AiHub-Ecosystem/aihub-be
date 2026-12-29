import { Readable } from 'node:stream';
import { AppError } from '@/common/errors/app-error';
import { createAppFastifyErrorOptions } from '@/common/http/transport/framework-error-responses';
import { createRequestLogging } from '@/common/observability/logging/request-logger';
import { generateRequestId } from '@/common/request-context/request-id';
import { hashOpaqueToken } from '@/common/security/opaque-token-issuer';
import {
  RATE_LIMITER,
  type RateLimitRequest,
} from '@/modules/gateway/admission/application/rate-limiter.port';
import { RateLimitGuard } from '@/modules/gateway/admission/presentation/rate-limit.guard';
import { GRADED_PIPELINE_ENGINE } from '@/modules/gateway/public/graded-pipeline';
import { IdempotencyService } from '@/modules/idempotency/application/idempotency-service';
import { InMemoryIdempotencyRepository } from '@/modules/idempotency/testing/in-memory-idempotency.repository';
import {
  API_KEY_AUTHENTICATOR,
  type AuthenticatedApiKey,
} from '@/modules/identity/api-keys/application/authentication/api-key-authenticator.port';
import { ApiKeyGuard } from '@/modules/identity/api-keys/presentation/guards/api-key.guard';
import { REQUEST_ENVIRONMENT_CONFIG } from '@/modules/identity/shared/application/request-environment-config.port';
import type { AuthenticatedRequest } from '@/modules/identity/shared/presentation/user-identity/authenticated-request';
import { UserIdentityGuard } from '@/modules/identity/shared/presentation/user-identity/user-identity.guard';
import { HttpExceptionFilter } from '@/modules/metering/public/http-exception-filter';
import { writeRequestCompletion } from '@/modules/metering/public/http-hooks';
import { METERING_FINALIZER } from '@/modules/metering/usage-recording/application/ports/metering-finalizer.port';
import { END_USER_ERASURE_FENCE } from '@/modules/privacy/public/end-user-erasure-fence';
import { WritingEmbedChartImage } from '@/modules/writing/grading/application/embed-session/writing-embed-chart-image';
import type { WritingEmbedSession } from '@/modules/writing/grading/application/embed-session/writing-embed-session.port';
import { WritingEmbedSessions } from '@/modules/writing/grading/application/embed-session/writing-embed-sessions';
import { ListWritingPracticeAttempts } from '@/modules/writing/grading/application/list-writing-practice-attempts';
import { WRITING_EMBED_BUNDLE_STORAGE } from '@/modules/writing/grading/application/writing-embed-bundle.port';
import { WRITING_EMBED_CONFIG_REPOSITORY } from '@/modules/writing/grading/application/writing-embed-config.port';
import { WritingPracticeAttemptRecorder } from '@/modules/writing/grading/application/writing-practice-attempt-recorder';
import {
  WRITING_PRACTICE_EXERCISE_SNAPSHOTS,
  WritingPracticeExerciseSnapshots,
} from '@/modules/writing/grading/application/writing-practice-exercise.service';
import type { WritingEmbedConfig } from '@/modules/writing/grading/domain/writing-embed-config';
import { CreateWritingEmbedSessionController } from '@/modules/writing/grading/presentation/create-writing-embed-session.controller';
import { WritingEmbedSessionImageController } from '@/modules/writing/grading/presentation/embed-session/writing-embed-session-image.controller';
import { WritingEmbedController } from '@/modules/writing/grading/presentation/origins/writing-embed.controller';
import { WritingEmbedSessionController } from '@/modules/writing/grading/presentation/writing-embed-session.controller';
import { WritingEmbedSessionGuard } from '@/modules/writing/grading/presentation/writing-embed-session.guard';
import { InMemoryWritingPracticeAttemptRepository } from '@/modules/writing/grading/testing/in-memory-writing-practice-attempt.repository';
import { InMemoryWritingPracticeExerciseRepository } from '@/modules/writing/grading/testing/in-memory-writing-practice-exercise.repository';
import { InMemoryWritingPracticeGradeRepository } from '@/modules/writing/grading/testing/in-memory-writing-practice-grade.repository';
import type { ExecutionContext } from '@nestjs/common';
import { APP_FILTER, Reflector } from '@nestjs/core';
import {
  FastifyAdapter,
  type NestFastifyApplication,
} from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import {
  bootTestHttpApplication,
  registerTestHttpApplication,
} from '../../../../../test/support/http/register-test-http-application';
import {
  rejectedAuthCount,
  rejectedRateLimitCount,
} from '../../../../../test/support/identity/api-key-authenticator.spec-support';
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

/** One exercise per learner, so each session has its own exercise to read. */
function exerciseIdOf(index: number): string {
  return `00000000-0000-4000-8000-${`${index}`.padStart(12, '0')}`;
}

function httpConfig(
  enabled: boolean,
  environment: 'sandbox' | 'production' = 'sandbox',
) {
  return useTestRuntimeConfiguration({
    NODE_ENV: 'test',
    AIHUB_RUNTIME_DATABASE_SCOPE: environment,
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
    getHandler: () => ({}),
    getClass: () => ({}),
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
    requireEnabled: jest.fn(() => {
      if (overrides.enabled === false)
        throw new AppError({
          code: 'FORBIDDEN',
          message: 'Writing embed sessions are disabled for this tier',
          retryable: false,
        });
    }),
    isEnabled: () => overrides.enabled ?? true,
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
    new Reflector(),
  );
  const request = {
    headers: { authorization: `Bearer ${token}` },
    ip: '127.0.0.1',
    routeOptions: { url: '/embed/writing-micro/v1/session/exercise' },
  };
  return { guard, request, sessions, authenticator, configs, fence, limiter };
}

const apiKeyGuard = {
  canActivate(context: ExecutionContext) {
    const request = context.switchToHttp().getRequest<AuthenticatedRequest>();
    request.aihubAuth = key;
    request.aihubApiKeyHash = session.apiKeyHash;
    return true;
  },
};

const identityGuard = {
  canActivate(context: ExecutionContext) {
    context.switchToHttp().getRequest<AuthenticatedRequest>().aihubIdentity = {
      userId: session.endUserId,
      organizationId: session.organizationId,
      scopes: [],
      mode: 'declared_id',
    };
    return true;
  },
};

describe('Writing embed session route and guard', () => {
  it('creates through the authenticated request context and does not reread x-api-key', async () => {
    const service = {
      create: jest.fn(async () => ({
        iframe_url: `https://sandbox.aihubproduction.com/embed/writing-micro/v1/#token=${token}`,
        exercise_id: session.exerciseId,
        expires_at: session.expiresAt.toISOString(),
      })),
    };
    const rateLimiter = {
      consume: jest.fn(async () => ({
        allowed: true,
        standing: { limit: key.rateLimitRpm, remaining: 99, resetInMs: 1_000 },
      })),
    };
    const moduleBuilder = Test.createTestingModule({
      controllers: [CreateWritingEmbedSessionController],
      providers: [
        { provide: WritingEmbedSessions, useValue: service },
        { provide: GRADED_PIPELINE_ENGINE, useValue: { execute: jest.fn() } },
        {
          provide: WRITING_PRACTICE_EXERCISE_SNAPSHOTS,
          useValue: { hooksFor: jest.fn() },
        },
        { provide: RATE_LIMITER, useValue: rateLimiter },
        {
          provide: METERING_FINALIZER,
          useValue: {
            finalize: jest.fn(async () => 'landed'),
            recordUndeliveredResponse: jest.fn(async () => undefined),
          },
        },
      ],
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

  it('keeps the token and iframe fragment URL out of real request logs, including refused calls', async () => {
    const written: string[] = [];
    const productionSession: WritingEmbedSession = {
      ...session,
      environment: 'production',
    };
    const productionEmbed: WritingEmbedConfig = {
      ...embed,
      environment: 'production',
    };
    const productionKey: AuthenticatedApiKey = {
      ...key,
      environment: 'production',
      allowedEnvironments: ['production'],
    };
    const fragmentUrl = `https://api.aihubproduction.com/embed/writing-micro/v1/#token=${token}`;
    const learnerView = {
      exercise: {
        meta: { type: 'gap_filling', exercise_id: session.exerciseId },
        exercise: [],
      },
      attempts: [],
    };
    const service = {
      create: jest.fn(async () => ({
        iframe_url: fragmentUrl,
        exercise_id: session.exerciseId,
        expires_at: session.expiresAt.toISOString(),
      })),
      requireEnabled: jest.fn(),
      find: jest.fn(async (rawToken: string) =>
        rawToken === token ? productionSession : undefined,
      ),
      learnerView: jest.fn(async () => learnerView),
      submitAttempt: jest.fn(async () => ({
        attempt_id: 'attempt-log',
        exercise_id: session.exerciseId,
        completed_at: null,
        server_receipt_time: '2026-12-15T06:00:01.000Z',
        status: 'verified' as const,
        score: { correct_count: 1, total: 1 },
      })),
      unauthorizedSession: () =>
        new AppError({
          code: 'UNAUTHORIZED',
          message: 'Writing embed session is unavailable',
          retryable: false,
        }),
    };
    let lookupError: AppError | undefined;
    let authenticatedKey = productionKey;
    const authenticator = {
      authenticateByHash: jest.fn(async () => {
        if (lookupError !== undefined) throw lookupError;
        return authenticatedKey;
      }),
    };
    const productionApiKeyGuard = {
      canActivate(context: ExecutionContext) {
        const request = context
          .switchToHttp()
          .getRequest<AuthenticatedRequest>();
        request.aihubAuth = productionKey;
        request.aihubApiKeyHash = productionSession.apiKeyHash;
        return true;
      },
    };
    const moduleRef = await Test.createTestingModule({
      controllers: [
        CreateWritingEmbedSessionController,
        WritingEmbedSessionController,
      ],
      providers: [
        { provide: WritingEmbedSessions, useValue: service },
        { provide: GRADED_PIPELINE_ENGINE, useValue: { execute: jest.fn() } },
        {
          provide: WRITING_PRACTICE_EXERCISE_SNAPSHOTS,
          useValue: { hooksFor: jest.fn() },
        },
        {
          provide: REQUEST_ENVIRONMENT_CONFIG,
          useValue: httpConfig(true, 'production'),
        },
        { provide: API_KEY_AUTHENTICATOR, useValue: authenticator },
        {
          provide: WRITING_EMBED_CONFIG_REPOSITORY,
          useValue: {
            findByEmbedId: jest.fn(async () => productionEmbed),
          },
        },
        {
          provide: END_USER_ERASURE_FENCE,
          useValue: {
            isFenced: jest.fn(async () => false),
          },
        },
        {
          provide: RATE_LIMITER,
          useValue: {
            consume: jest.fn(async () => ({ allowed: true })),
          },
        },
        {
          provide: METERING_FINALIZER,
          useValue: {
            finalize: jest.fn(async () => 'landed'),
            recordUndeliveredResponse: jest.fn(async () => undefined),
          },
        },
        { provide: APP_FILTER, useClass: HttpExceptionFilter },
      ],
    })
      .overrideGuard(ApiKeyGuard)
      .useValue(productionApiKeyGuard)
      .overrideGuard(UserIdentityGuard)
      .useValue(identityGuard)
      .overrideGuard(RateLimitGuard)
      .useValue({ canActivate: () => true })
      .compile();
    const app = moduleRef.createNestApplication<NestFastifyApplication>(
      new FastifyAdapter({
        ...createRequestLogging(
          { write: (line) => written.push(line) },
          'info',
        ),
        ...createAppFastifyErrorOptions(writeRequestCompletion),
        genReqId: () => generateRequestId(),
      }),
      { bufferLogs: true },
    );
    registerTestHttpApplication(app);
    try {
      await app.init();
      await app.getHttpAdapter().getInstance().ready();
      const created = await app.inject({
        method: 'POST',
        url: '/v2/ielts/writing/embed-sessions',
        headers: { 'x-api-key': 'not-a-log-field' },
        payload: { exercise_id: session.exerciseId },
      });
      expect(created.statusCode).toBe(201);
      const read = await app.inject({
        method: 'GET',
        url: '/embed/writing-micro/v1/session/exercise',
        headers: { authorization: `Bearer ${token}` },
      });
      expect(read.statusCode).toBe(200);
      expect(read.headers['cache-control']).toBe('no-store');
      expect(authenticator.authenticateByHash).toHaveBeenCalledWith({
        hash: productionSession.apiKeyHash,
        environment: 'production',
        forceFresh: true,
      });
      const submitted = await app.inject({
        method: 'POST',
        url: '/embed/writing-micro/v1/session/attempts',
        headers: {
          authorization: `Bearer ${token}`,
          'idempotency-key': 'log-attempt-key',
        },
        payload: { answers: { '1': 'right' } },
      });
      expect(submitted.statusCode).toBe(200);
      expect(submitted.headers['cache-control']).toBe('no-store');

      lookupError = new AppError({
        code: 'RATE_LIMITED',
        message: 'Too many API-key lookups',
        retryable: true,
        retryAfterMs: 45_000,
      });
      const refused = await app.inject({
        method: 'GET',
        url: '/embed/writing-micro/v1/session/exercise',
        headers: { authorization: `Bearer ${token}` },
      });
      expect(refused.statusCode).toBe(429);
      expect(refused.headers['retry-after']).toBe('45');
      expect(refused.json<unknown>()).toMatchObject({
        error: { code: 'RATE_LIMITED', retry_after_ms: 45_000 },
      });

      lookupError = new AppError({
        code: 'UNAUTHORIZED',
        message: 'Authentication is required',
        retryable: false,
      });
      const unauthorized = await app.inject({
        method: 'GET',
        url: '/embed/writing-micro/v1/session/exercise',
        headers: { authorization: `Bearer ${token}` },
      });
      expect(unauthorized.statusCode).toBe(401);
      expect(unauthorized.headers['cache-control']).toBe('no-store');
      expect(unauthorized.json<unknown>()).toMatchObject({
        error: {
          code: 'UNAUTHORIZED',
          message: 'Writing embed session is unavailable',
        },
      });

      lookupError = new AppError({
        code: 'FORBIDDEN',
        message: 'Organization is not active',
        retryable: false,
      });
      const suspended = await app.inject({
        method: 'GET',
        url: '/embed/writing-micro/v1/session/exercise',
        headers: { authorization: `Bearer ${token}` },
      });
      expect(suspended.statusCode).toBe(401);
      expect(suspended.json<unknown>()).toMatchObject({
        error: {
          code: 'UNAUTHORIZED',
          message: 'Writing embed session is unavailable',
        },
      });

      lookupError = undefined;
      authenticatedKey = { ...productionKey, scopes: [] };
      const entitlementRemoved = await app.inject({
        method: 'GET',
        url: '/embed/writing-micro/v1/session/exercise',
        headers: { authorization: `Bearer ${token}` },
      });
      expect(entitlementRemoved.statusCode).toBe(401);
      expect(entitlementRemoved.json<unknown>()).toMatchObject({
        error: {
          code: 'UNAUTHORIZED',
          message: 'Writing embed session is unavailable',
        },
      });

      const logText = written.join('');
      const events = written
        .map(
          (line) =>
            JSON.parse(line) as { event?: string; http_status?: number },
        )
        .filter((entry) => entry.event === 'request_completed');
      expect(events.map((entry) => entry.http_status)).toEqual([
        201, 200, 200, 429, 401, 401, 401,
      ]);
      expect(logText).not.toContain(token);
      expect(logText).not.toContain(fragmentUrl);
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
      isEnabled: () => true,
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
    const images = {
      getQuestionImage: jest.fn(async () => ({
        contentType: 'image/png' as const,
        bytes: Buffer.from([0x89, 0x50, 0x4e, 0x47]),
      })),
      notFound: () =>
        new AppError({
          code: 'NOT_FOUND',
          message: 'Writing embed question image was not found',
          retryable: false,
        }),
    };
    const moduleBuilder = Test.createTestingModule({
      controllers: [
        WritingEmbedController,
        WritingEmbedSessionController,
        WritingEmbedSessionImageController,
      ],
      providers: [
        { provide: REQUEST_ENVIRONMENT_CONFIG, useValue: configuration },
        { provide: WRITING_EMBED_BUNDLE_STORAGE, useValue: bundle },
        { provide: RATE_LIMITER, useValue: organizationLimiter },
        Reflector,
        RateLimitGuard,
        {
          provide: WRITING_EMBED_CONFIG_REPOSITORY,
          useValue: { findByEmbedId: jest.fn(async () => embed) },
        },
        { provide: WritingEmbedSessions, useValue: service },
        { provide: WritingEmbedChartImage, useValue: images },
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
        sandboxRateLimitRpm: 120,
        sandboxBucket: 'embed',
      });
      guardOrder.length = 0;
      organizationLimiter.consume.mockClear();
      const imageResponse = await app.inject({
        method: 'GET',
        url: '/embed/writing-micro/v1/session/questions/1/image',
        headers: { authorization: `Bearer ${token}` },
      });
      expect(imageResponse.statusCode).toBe(200);
      expect(imageResponse.headers['cache-control']).toBe('no-store');
      expect(imageResponse.headers['content-type']).toBe('image/png');
      expect(images.getQuestionImage).toHaveBeenCalledWith(
        session,
        1,
        expect.any(AbortSignal),
      );
      expect(bundle.open).not.toHaveBeenCalled();
      expect(guardOrder).toEqual(['session']);
      expect(organizationLimiter.consume).not.toHaveBeenCalled();
    } finally {
      await app?.close();
    }
  });

  it('relaxes CSP and keeps no-transform only when mode=session and the tier is enabled', async () => {
    async function entry(
      enabled: boolean,
      mode: string | readonly string[] | undefined,
    ) {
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
          {
            provide: WritingEmbedSessions,
            useValue: { isEnabled: () => enabled },
          },
        ],
      }).compile();
      const app = await bootTestHttpApplication(moduleRef);
      try {
        const query = new URLSearchParams({
          e: embed.embedId,
          parent: embed.origins[0]!,
        });
        if (typeof mode === 'string') query.set('mode', mode);
        else mode?.forEach((value) => query.append('mode', value));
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
    expect(enabled.statusCode).toBe(200);
    expect(enabled.headers['content-security-policy']).toContain(
      "connect-src 'self'",
    );
    expect(enabled.headers['cache-control']).toBe('no-store, no-transform');
    const disabled = await entry(false, 'session');
    const unknown = await entry(true, 'unknown');
    const empty = await entry(true, '');
    const repeated = await entry(true, ['session', 'session']);
    const long = await entry(true, 'x'.repeat(128));
    const legacy = await entry(true, undefined);
    for (const response of [disabled, unknown, empty, repeated, long, legacy]) {
      expect(response.statusCode).toBe(200);
      expect(response.headers['content-security-policy']).toContain(
        "connect-src 'none'",
      );
      expect(response.headers['cache-control']).toBe('no-store');
      expect(response.body).toBe(legacy.body);
    }
  });

  it.each([
    ['missing token', {}, undefined, false],
    ['malformed token', { authorization: 'Bearer bad' }, undefined, false],
    ['unknown token', { authorization: `Bearer ${token}` }, null, true],
  ])('returns one 401 for %s', async (_case, headers, found, shouldFind) => {
    const harness = guardHarness(found === null ? { found: null } : {});
    const request = { ...harness.request, headers };
    await expect(
      harness.guard.canActivate(contextFor(request)),
    ).rejects.toMatchObject({
      code: 'UNAUTHORIZED',
      message: 'Writing embed session is unavailable',
    });
    expect(harness.sessions.find.mock.calls).toEqual(
      shouldFind ? [[token]] : [],
    );
  });

  it.each([
    ['expired session', { found: { ...session, expiresAt: new Date(0) } }],
    [
      'unknown creating key',
      {
        keyError: new AppError({
          code: 'UNAUTHORIZED',
          message: 'Authentication is required',
          retryable: false,
        }),
      },
    ],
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
      'creating key is not allowed in this Environment',
      {
        keyError: new AppError({
          code: 'ENVIRONMENT_NOT_ALLOWED',
          message: 'API key is not allowed in this environment',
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

  it('keeps repeated revoked-key calls at the same 401 session response', async () => {
    const before = await rejectedAuthCount();
    const harness = guardHarness({
      keyError: new AppError({
        code: 'UNAUTHORIZED',
        message: 'Authentication is required',
        retryable: false,
      }),
    });
    for (let index = 0; index < 25; index += 1) {
      await expect(
        harness.guard.canActivate(contextFor(harness.request)),
      ).rejects.toMatchObject({
        code: 'UNAUTHORIZED',
        message: 'Writing embed session is unavailable',
      });
    }
    expect(harness.authenticator.authenticateByHash).toHaveBeenCalledTimes(25);
    // ApiKeyAuthenticator owns counting authenticator refusals; the guard must not double-count them.
    expect(await rejectedAuthCount()).toBe(before);
  });

  it('records one auth rejection when the creating key loses writing.exercise', async () => {
    const before = await rejectedAuthCount();
    const harness = guardHarness({
      authenticatedKey: { ...key, scopes: [] },
    });
    await expect(
      harness.guard.canActivate(contextFor(harness.request)),
    ).rejects.toMatchObject({
      code: 'UNAUTHORIZED',
      message: 'Writing embed session is unavailable',
    });
    expect(await rejectedAuthCount()).toBe(before + 1);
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
        contextFor({
          headers: {},
          query: { token },
          routeOptions: { url: '/embed/writing-micro/v1/session/exercise' },
        }),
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
      forceFresh: true,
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
    const before = await rejectedRateLimitCount();
    const harness = guardHarness({
      rateDecisions: [{ allowed: false, retryAfterMs: 5_000 }],
    });
    await expect(
      harness.guard.canActivate(contextFor(harness.request)),
    ).rejects.toMatchObject({ code: 'RATE_LIMITED', retryAfterMs: 5_000 });
    expect(harness.limiter.consume).toHaveBeenCalledTimes(1);
    expect(await rejectedRateLimitCount()).toBe(before + 1);
  });

  it('passes an API-key lookup limit through as a retryable rate limit', async () => {
    const harness = guardHarness({
      keyError: new AppError({
        code: 'RATE_LIMITED',
        message: 'Too many API-key lookups',
        retryable: true,
        retryAfterMs: 45_000,
      }),
    });
    await expect(
      harness.guard.canActivate(contextFor(harness.request)),
    ).rejects.toMatchObject({
      code: 'RATE_LIMITED',
      httpStatus: 429,
      retryAfterMs: 45_000,
    });
    expect(harness.sessions.find).toHaveBeenCalledWith(token);
    expect(harness.limiter.consume).not.toHaveBeenCalled();
  });

  it('keeps authenticator infrastructure failures as 5xx errors', async () => {
    const harness = guardHarness({
      keyError: new AppError({
        code: 'DATABASE_UNAVAILABLE',
        message: 'API-key store unavailable',
        retryable: true,
      }),
    });
    await expect(
      harness.guard.canActivate(contextFor(harness.request)),
    ).rejects.toMatchObject({ code: 'DATABASE_UNAVAILABLE', httpStatus: 503 });
  });

  it('submits objective attempts through POST /session/attempts with totals only, scoping, replay, and 20/24h limit', async () => {
    const owner = {
      environment: 'sandbox' as const,
      organizationId: session.organizationId,
      endUserId: session.endUserId,
    };
    const otherExerciseId = '22222222-2222-4222-8222-222222222222';
    const secondToken = 'b'.repeat(43);
    const secondSession: WritingEmbedSession = {
      ...session,
      tokenHash: 'ef'.repeat(32),
    };
    const exercises = new InMemoryWritingPracticeExerciseRepository();
    exercises.insert({
      ...owner,
      exerciseId: session.exerciseId,
      sessionId: '33333333-3333-4333-8333-333333333333',
      exerciseIndex: 1,
      meta: { type: 'gap_filling', number_of_questions: 1 },
      exercise: [
        {
          questions_no: 1,
          question_text: 'Complete.',
          question_image: null,
          correct: ['right'],
        },
      ],
      plannedTypes: ['gap_filling'],
    });
    const attempts = new InMemoryWritingPracticeAttemptRepository();
    const snapshots = new WritingPracticeExerciseSnapshots(exercises);
    const idempotency = new InMemoryIdempotencyRepository();
    const grades = new InMemoryWritingPracticeGradeRepository();
    const recorder = new WritingPracticeAttemptRecorder(
      new IdempotencyService(idempotency),
      snapshots,
      attempts,
      grades,
    );
    const service = new WritingEmbedSessions(
      { findConfig: jest.fn(async () => embed) } as never,
      snapshots,
      {
        insert: jest.fn(),
        find: jest.fn(async (hash: string) =>
          hash === 'ef'.repeat(32) ? secondSession : session,
        ),
        deleteExpired: jest.fn(),
      },
      attempts,
      { enabled: true },
      recorder,
    );
    const moduleRef = await Test.createTestingModule({
      controllers: [WritingEmbedSessionController],
      providers: [
        { provide: WritingEmbedSessions, useValue: service },
        { provide: GRADED_PIPELINE_ENGINE, useValue: { execute: jest.fn() } },
        {
          provide: WRITING_PRACTICE_EXERCISE_SNAPSHOTS,
          useValue: { hooksFor: jest.fn() },
        },
        { provide: REQUEST_ENVIRONMENT_CONFIG, useValue: httpConfig(true) },
        {
          provide: API_KEY_AUTHENTICATOR,
          useValue: {
            authenticate: jest.fn(),
            authenticateByHash: jest.fn(async () => key),
          },
        },
        {
          provide: WRITING_EMBED_CONFIG_REPOSITORY,
          useValue: { findByEmbedId: jest.fn(async () => embed) },
        },
        {
          provide: END_USER_ERASURE_FENCE,
          useValue: { isFenced: jest.fn(async () => false) },
        },
        {
          provide: RATE_LIMITER,
          useValue: { consume: jest.fn(async () => ({ allowed: true })) },
        },
        {
          provide: METERING_FINALIZER,
          useValue: {
            finalize: jest.fn(async () => 'landed'),
            recordUndeliveredResponse: jest.fn(async () => undefined),
          },
        },
        { provide: APP_FILTER, useClass: HttpExceptionFilter },
      ],
    }).compile();
    const app = await bootTestHttpApplication(moduleRef);
    const sessionsFind = jest
      .spyOn(service, 'find')
      .mockImplementation(async (rawToken: string) =>
        rawToken === token
          ? session
          : rawToken === secondToken
            ? secondSession
            : undefined,
      );
    try {
      const first = await app.inject({
        method: 'POST',
        url: `/embed/writing-micro/v1/session/attempts?exercise_id=${otherExerciseId}`,
        headers: {
          authorization: `Bearer ${token}`,
          'idempotency-key': 'browser-key',
        },
        payload: { answers: { '1': 'right' } },
      });
      expect(first.statusCode).toBe(200);
      expect(first.headers['cache-control']).toBe('no-store');
      const firstData = first.json<{ data: Record<string, unknown> }>().data;
      expect(Object.keys(firstData).sort()).toEqual([
        'attempt_id',
        'completed_at',
        'exercise_id',
        'score',
        'server_receipt_time',
        'status',
      ]);
      expect(firstData).toMatchObject({
        exercise_id: session.exerciseId,
        status: 'verified',
        score: { correct_count: 1, total: 1 },
      });
      expect(firstData).not.toHaveProperty('answers');
      expect(firstData).not.toHaveProperty('from_embed_session');

      const replay = await app.inject({
        method: 'POST',
        url: '/embed/writing-micro/v1/session/attempts',
        headers: {
          authorization: `Bearer ${secondToken}`,
          'idempotency-key': 'browser-key',
        },
        payload: { answers: { '1': 'right' } },
      });
      expect(replay.statusCode).toBe(200);
      expect(replay.json<{ data: Record<string, unknown> }>().data).toEqual(
        firstData,
      );

      const forgedBody = await app.inject({
        method: 'POST',
        url: '/embed/writing-micro/v1/session/attempts',
        headers: {
          authorization: `Bearer ${token}`,
          'idempotency-key': 'forged-body-key',
        },
        payload: { exercise_id: otherExerciseId, answers: { '1': 'right' } },
      });
      expect(forgedBody.statusCode).toBe(400);

      const missingKey = await app.inject({
        method: 'POST',
        url: '/embed/writing-micro/v1/session/attempts',
        headers: { authorization: `Bearer ${token}` },
        payload: { answers: { '1': 'right' } },
      });
      expect(missingKey.statusCode).toBe(400);

      const history = await new ListWritingPracticeAttempts(
        snapshots,
        attempts,
      ).execute(owner, session.exerciseId, {});
      expect(history.attempts).toHaveLength(1);
      expect(history.attempts[0]).not.toHaveProperty('from_embed_session');
      expect(history.attempts[0]).not.toHaveProperty('fromEmbedSession');
      const view = await service.learnerView(session);
      expect(view.attempts[0]).not.toHaveProperty('from_embed_session');
      expect(view.attempts[0]).not.toHaveProperty('fromEmbedSession');

      const baseMs = Date.parse('2026-12-15T06:00:01.000Z');
      for (let index = 1; index < 20; index += 1) {
        attempts.setNow(new Date(baseMs + index * 1_000));
        const response = await app.inject({
          method: 'POST',
          url: '/embed/writing-micro/v1/session/attempts',
          headers: {
            authorization: `Bearer ${token}`,
            'idempotency-key': `browser-key-${index}`,
          },
          payload: { answers: { '1': 'right' } },
        });
        expect(response.statusCode).toBe(200);
      }

      attempts.setNow(new Date(baseMs + 60_000));
      const limited = await app.inject({
        method: 'POST',
        url: '/embed/writing-micro/v1/session/attempts',
        headers: {
          authorization: `Bearer ${token}`,
          'idempotency-key': 'browser-key-20',
        },
        payload: { answers: { '1': 'right' } },
      });
      expect(limited.statusCode).toBe(429);
      expect(limited.headers['retry-after']).toBe(
        String(Math.ceil((24 * 60 * 60 * 1_000 - 60_000) / 1_000)),
      );
      expect(limited.json<unknown>()).toMatchObject({
        error: { code: 'RATE_LIMITED' },
      });
      expect(sessionsFind).toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  it('lets 30 sessions of one API key open and submit inside one minute', async () => {
    const tokens = Array.from({ length: 30 }, (_unused, index) =>
      `${index}`.padStart(43, 'a'),
    );
    const counts = new Map<string, number>();
    const embedBound = {
      consume: jest.fn(async (request: RateLimitRequest) => {
        const bucket =
          request.sandboxBucket === 'embed'
            ? `${request.apiKeyId}:embed`
            : request.sandboxRateLimitRpm === undefined
              ? request.organizationId
              : `${request.apiKeyId}:api`;
        const count = (counts.get(bucket) ?? 0) + 1;
        counts.set(bucket, count);
        const limit =
          request.sandboxBucket === 'embed'
            ? 120
            : (request.sandboxRateLimitRpm ?? request.rateLimitRpm);
        return count > limit
          ? { allowed: false, retryAfterMs: 60_000 }
          : { allowed: true };
      }),
    };
    const exercises = new InMemoryWritingPracticeExerciseRepository();
    const attempts = new InMemoryWritingPracticeAttemptRepository();
    const snapshots = new WritingPracticeExerciseSnapshots(exercises);
    const attemptRecorder = new WritingPracticeAttemptRecorder(
      new IdempotencyService(new InMemoryIdempotencyRepository()),
      snapshots,
      attempts,
      new InMemoryWritingPracticeGradeRepository(),
    );
    tokens.forEach((rawToken, index) => {
      exercises.insert({
        environment: 'sandbox',
        organizationId: session.organizationId,
        endUserId: `learner_embed_${index}`,
        exerciseId: exerciseIdOf(index),
        sessionId: hashOpaqueToken(rawToken),
        exerciseIndex: 1,
        meta: { type: 'gap_filling', number_of_questions: 1 },
        exercise: [
          {
            questions_no: 1,
            question_text: 'Complete.',
            question_image: null,
            correct: ['right'],
          },
        ],
        plannedTypes: ['gap_filling'],
      });
    });
    const service = new WritingEmbedSessions(
      { findConfig: jest.fn(async () => embed) } as never,
      snapshots,
      {
        insert: jest.fn(),
        find: jest.fn(async (hash: string) => {
          const index = tokens.findIndex(
            (rawToken) => hashOpaqueToken(rawToken) === hash,
          );
          return index === -1
            ? undefined
            : {
                ...session,
                endUserId: `learner_embed_${index}`,
                exerciseId: exerciseIdOf(index),
                tokenHash: hash,
              };
        }),
        deleteExpired: jest.fn(),
      },
      attempts,
      { enabled: true },
      attemptRecorder,
    );
    const moduleRef = await Test.createTestingModule({
      controllers: [WritingEmbedSessionController],
      providers: [
        { provide: WritingEmbedSessions, useValue: service },
        { provide: REQUEST_ENVIRONMENT_CONFIG, useValue: httpConfig(true) },
        {
          provide: API_KEY_AUTHENTICATOR,
          useValue: { authenticateByHash: jest.fn(async () => key) },
        },
        {
          provide: WRITING_EMBED_CONFIG_REPOSITORY,
          useValue: { findByEmbedId: jest.fn(async () => embed) },
        },
        {
          provide: END_USER_ERASURE_FENCE,
          useValue: { isFenced: jest.fn(async () => false) },
        },
        { provide: RATE_LIMITER, useValue: embedBound },
        {
          provide: METERING_FINALIZER,
          useValue: {
            finalize: jest.fn(async () => 'landed'),
            recordUndeliveredResponse: jest.fn(async () => undefined),
          },
        },
        { provide: APP_FILTER, useClass: HttpExceptionFilter },
      ],
    }).compile();
    const app = await bootTestHttpApplication(moduleRef);
    try {
      for (const [index, rawToken] of tokens.entries()) {
        const open = await app.inject({
          method: 'GET',
          url: '/embed/writing-micro/v1/session/exercise',
          headers: { authorization: `Bearer ${rawToken}` },
        });
        expect(open.statusCode).toBe(200);
        const submitted = await app.inject({
          method: 'POST',
          url: '/embed/writing-micro/v1/session/attempts',
          headers: {
            authorization: `Bearer ${rawToken}`,
            'idempotency-key': `learner-${index}`,
          },
          payload: { answers: { '1': 'right' } },
        });
        expect(submitted.statusCode).toBe(200);
      }
      expect(counts.get(`${key.apiKeyId}:api`)).toBeUndefined();
      expect(counts.get(`${key.apiKeyId}:embed`)).toBe(60);
      let retryAfter: string | undefined;
      for (let index = 0; index < 61; index += 1) {
        const refused = await app.inject({
          method: 'GET',
          url: '/embed/writing-micro/v1/session/exercise',
          headers: { authorization: `Bearer ${tokens[index % tokens.length]}` },
        });
        expect(refused.statusCode).toBe(index === 60 ? 429 : 200);
        if (index === 60) retryAfter = refused.headers['retry-after'];
      }
      expect(retryAfter).toBe('60');
      expect(counts.get(`${key.apiKeyId}:embed`)).toBe(121);

      const keyRequests = await Promise.all(
        Array.from({ length: 6 }, () =>
          embedBound.consume({
            organizationId: key.organizationId,
            apiKeyId: key.apiKeyId,
            rateLimitRpm: key.rateLimitRpm,
            sandboxRateLimitRpm: 5,
          }),
        ),
      );
      expect(keyRequests.map(({ allowed }) => allowed)).toEqual([
        true,
        true,
        true,
        true,
        true,
        false,
      ]);
    } finally {
      await app.close();
    }
  });
});
