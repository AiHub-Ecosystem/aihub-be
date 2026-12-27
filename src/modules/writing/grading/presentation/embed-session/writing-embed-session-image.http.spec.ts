import { Readable } from 'node:stream';

import type { ExecutionContext } from '@nestjs/common';
import { APP_FILTER, Reflector } from '@nestjs/core';
import {
  FastifyAdapter,
  type NestFastifyApplication,
} from '@nestjs/platform-fastify';
import { Test, type TestingModule } from '@nestjs/testing';
import sharp from 'sharp';

import { TASK1_SAMPLE_IMAGE_URL } from '@/catalog/operations/operation-catalog';
import { AppError } from '@/common/errors/app-error';
import { createAppFastifyErrorOptions } from '@/common/http/transport/framework-error-responses';
import { createRequestLogging } from '@/common/observability/logging/request-logger';
import { generateRequestId } from '@/common/request-context/request-id';
import { hashOpaqueToken } from '@/common/security/opaque-token-issuer';
import type { RetainedWritingExerciseResponse } from '@/contracts/writing/v2/exercises';
import {
  RATE_LIMITER,
  type RateLimitDecision,
  type RateLimitRequest,
} from '@/modules/gateway/admission/application/rate-limiter.port';
import { API_KEY_AUTHENTICATOR } from '@/modules/identity/api-keys/application/authentication/api-key-authenticator.port';
import { REQUEST_ENVIRONMENT_CONFIG } from '@/modules/identity/shared/application/request-environment-config.port';
import type { AuthenticatedRequest } from '@/modules/identity/shared/presentation/user-identity/authenticated-request';
import { HttpExceptionFilter } from '@/modules/metering/public/http-exception-filter';
import { writeRequestCompletion } from '@/modules/metering/public/http-hooks';
import { METERING_FINALIZER } from '@/modules/metering/usage-recording/application/ports/metering-finalizer.port';
import { END_USER_ERASURE_FENCE } from '@/modules/privacy/public/end-user-erasure-fence';
import { WritingEmbedChartImage } from '@/modules/writing/grading/application/embed-session/writing-embed-chart-image';
import type {
  WritingEmbedChartImageRef,
  WritingEmbedChartImageStoragePort,
  WritingEmbedChartRevocationPort,
} from '@/modules/writing/grading/application/embed-session/writing-embed-image.port';
import type { WritingEmbedSession } from '@/modules/writing/grading/application/embed-session/writing-embed-session.port';
import { WritingEmbedSessions } from '@/modules/writing/grading/application/embed-session/writing-embed-sessions';
import { WRITING_EMBED_BUNDLE_STORAGE } from '@/modules/writing/grading/application/writing-embed-bundle.port';
import { WRITING_EMBED_CONFIG_REPOSITORY } from '@/modules/writing/grading/application/writing-embed-config.port';
import { WritingPracticeExerciseSnapshots } from '@/modules/writing/grading/application/writing-practice-exercise.service';
import type { WritingEmbedConfig } from '@/modules/writing/grading/domain/writing-embed-config';
import { WritingEmbedSessionImageController } from '@/modules/writing/grading/presentation/embed-session/writing-embed-session-image.controller';
import { WritingEmbedController } from '@/modules/writing/grading/presentation/origins/writing-embed.controller';
import { WritingEmbedSessionController } from '@/modules/writing/grading/presentation/writing-embed-session.controller';
import { WritingEmbedSessionGuard } from '@/modules/writing/grading/presentation/writing-embed-session.guard';
import { InMemoryWritingPracticeExerciseRepository } from '@/modules/writing/grading/testing/in-memory-writing-practice-exercise.repository';
import { fixtureJson } from '../../../../../../test/support/fixtures/json-fixtures';
import {
  bootTestHttpApplication,
  registerTestHttpApplication,
} from '../../../../../../test/support/http/register-test-http-application';
import { useTestRuntimeConfiguration } from '../../../../../../test/support/runtime/test-runtime-configuration';

const ASSET_ID = 'chart_01J00000000000000000000001';
const REVOKED_ASSET_ID = 'chart_01J00000000000000000000002';
const PUBLISHED_KEY = `writing-charts/${ASSET_ID}/published`;
const REVOKED_KEY = `writing-charts/${REVOKED_ASSET_ID}/published`;
const SANDBOX_CHART_URL = `https://s3.wispace.app/aihub-sandbox-writing-charts/${PUBLISHED_KEY}`;
const REVOKED_CHART_URL = `https://s3.wispace.app/aihub-sandbox-writing-charts/${REVOKED_KEY}`;
const SHARED_TASK1_KEY = 'ca95bd4ab522946d';
const PROD_CHART_URL = `https://s3.wispace.app/aihub-writing-charts/${PUBLISHED_KEY}`;

const token = 'a'.repeat(43);
const otherToken = 'b'.repeat(43);
const session: WritingEmbedSession = {
  environment: 'sandbox',
  organizationId: 'org_embed_img',
  endUserId: 'learner_embed_img',
  tokenHash: hashOpaqueToken(token),
  apiKeyHash: 'cd'.repeat(32),
  exerciseId: '11111111-1111-4111-8111-111111111111',
  embedId: 'embed_img',
  parentOrigin: 'https://parent.example',
  expiresAt: new Date(Date.now() + 60_000),
};
const otherSession: WritingEmbedSession = {
  ...session,
  organizationId: 'org_other_img',
  endUserId: 'learner_other_img',
  tokenHash: hashOpaqueToken(otherToken),
  exerciseId: '22222222-2222-4222-8222-222222222222',
};
const embed: WritingEmbedConfig = {
  embedId: session.embedId,
  organizationId: session.organizationId,
  environment: 'sandbox',
  origins: [session.parentOrigin],
};
const apiKey = {
  organizationId: session.organizationId,
  apiKeyId: 'key_embed_img',
  environment: 'sandbox' as const,
  scopes: ['writing.exercise'],
  rateLimitRpm: 100,
  sandboxRateLimitRpm: 5,
  maxConcurrent: 1,
  monthlyRequestQuota: null,
  hardStopOnQuota: false,
  allowedEnvironments: ['sandbox' as const],
};

function httpConfig(environment: 'sandbox' | 'production' = 'sandbox') {
  return useTestRuntimeConfiguration({
    NODE_ENV: 'test',
    AIHUB_RUNTIME_DATABASE_SCOPE: environment,
    AIHUB_SANDBOX_HOST: 'sandbox.test',
    AIHUB_WRITING_EMBED_SESSIONS_ENABLED: 'true',
  });
}

function createFakeRateLimiter() {
  const counts = new Map<string, number>();
  const calls: RateLimitRequest[] = [];
  const consume = jest.fn(
    async (request: RateLimitRequest): Promise<RateLimitDecision> => {
      calls.push(request);
      const orgCount = (counts.get(request.organizationId) ?? 0) + 1;
      counts.set(request.organizationId, orgCount);
      let blocked = orgCount > request.rateLimitRpm;
      if (request.sandboxRateLimitRpm !== undefined) {
        const sandboxKey =
          request.sandboxBucket === 'embed'
            ? `${request.apiKeyId}:embed`
            : `${request.apiKeyId}:api`;
        const sandboxCount = (counts.get(sandboxKey) ?? 0) + 1;
        counts.set(sandboxKey, sandboxCount);
        if (sandboxCount > request.sandboxRateLimitRpm) blocked = true;
      }
      const standing = {
        limit: request.rateLimitRpm,
        remaining: Math.max(0, request.rateLimitRpm - orgCount),
        resetInMs: 60_000,
      };
      return blocked
        ? { allowed: false, retryAfterMs: 60_000, standing }
        : { allowed: true, standing };
    },
  );
  return { counts, calls, limiter: { consume } };
}

function task1Fixture(): RetainedWritingExerciseResponse {
  const body = fixtureJson('ai-writing', 'micro-task1-image.response.json');
  if (typeof body !== 'object' || body === null || !('data' in body)) {
    throw new Error('bad fixture');
  }
  return structuredClone(body.data) as RetainedWritingExerciseResponse;
}

async function bootImageTestApp(
  moduleRef: TestingModule,
  captureLogs?: string[],
): Promise<NestFastifyApplication> {
  if (captureLogs === undefined) {
    return bootTestHttpApplication(moduleRef);
  }
  const app = moduleRef.createNestApplication<NestFastifyApplication>(
    new FastifyAdapter({
      ...createRequestLogging(
        { write: (line) => captureLogs.push(line) },
        'info',
      ),
      ...createAppFastifyErrorOptions(writeRequestCompletion),
      genReqId: () => generateRequestId(),
    }),
    { bufferLogs: true },
  );
  registerTestHttpApplication(app);
  await app.init();
  await app.getHttpAdapter().getInstance().ready();
  return app;
}

async function tinyPng(): Promise<Buffer> {
  return sharp({
    create: {
      width: 2,
      height: 2,
      channels: 3,
      background: { r: 10, g: 120, b: 220 },
    },
  })
    .png()
    .toBuffer();
}

function expectServedPng(
  response: {
    readonly statusCode: number;
    readonly headers: Readonly<Record<string, unknown>>;
    readonly rawPayload: Buffer;
  },
  expected: Buffer,
): void {
  expect(response.statusCode).toBe(200);
  expect(response.headers['content-type']).toBe('image/png');
  expect(response.headers['cache-control']).toBe('no-store');
  expect(response.headers['x-content-type-options']).toBe('nosniff');
  expect(response.rawPayload.equals(expected)).toBe(true);
}

describe('GET /embed/writing-micro/v1/session/questions/:question_no/image', () => {
  async function createHarness(options?: {
    readonly captureLogs?: string[];
    readonly readPublishedObject?: WritingEmbedChartImageStoragePort['readPublishedObject'];
    readonly isRevoked?: WritingEmbedChartRevocationPort['isRevoked'];
    readonly useRealGuard?: boolean;
  }) {
    const png = await tinyPng();
    const exercises = new InMemoryWritingPracticeExerciseRepository();
    exercises.insert({
      environment: 'sandbox',
      organizationId: session.organizationId,
      endUserId: session.endUserId,
      exerciseId: session.exerciseId,
      sessionId: '33333333-3333-4333-8333-333333333333',
      exerciseIndex: 1,
      meta: { type: 'gap_filling', number_of_questions: 13 },
      exercise: [
        {
          questions_no: 1,
          question_text: 'Valid',
          question_image: SANDBOX_CHART_URL,
        },
        { questions_no: 2, question_text: 'None', question_image: null },
        {
          questions_no: 3,
          question_text: 'Sample',
          question_image: TASK1_SAMPLE_IMAGE_URL,
        },
        {
          questions_no: 4,
          question_text: 'External',
          question_image: 'https://evil.example/a.png',
        },
        {
          questions_no: 5,
          question_text: 'Lookalike',
          question_image: `https://s3.wispace.app.evil.example/aihub-sandbox-writing-charts/${PUBLISHED_KEY}`,
        },
        {
          questions_no: 6,
          question_text: 'Traversal',
          question_image: `https://s3.wispace.app/aihub-sandbox-writing-charts/writing-charts/../${PUBLISHED_KEY}`,
        },
        {
          questions_no: 7,
          question_text: 'WrongEnv',
          question_image: PROD_CHART_URL,
        },
        {
          questions_no: 8,
          question_text: 'Revoked',
          question_image: REVOKED_CHART_URL,
        },
        {
          questions_no: 9,
          question_text: 'NestedShared',
          question_image:
            'https://s3.wispace.app/ielts-task1/speaking-answers/part-1/a.webm',
        },
        {
          questions_no: 10,
          question_text: 'LongShared',
          question_image: `https://s3.wispace.app/ielts-task1/${SHARED_TASK1_KEY}a`,
        },
        {
          questions_no: 11,
          question_text: 'ShortShared',
          question_image: `https://s3.wispace.app/ielts-task1/${SHARED_TASK1_KEY.slice(0, 15)}`,
        },
        {
          questions_no: 12,
          question_text: 'UpperShared',
          question_image: `https://s3.wispace.app/ielts-task1/${SHARED_TASK1_KEY.toUpperCase()}`,
        },
        {
          questions_no: 13,
          question_text: 'OtherBucket',
          question_image: `https://s3.wispace.app/other-bucket/${SHARED_TASK1_KEY}`,
        },
      ],
      plannedTypes: ['gap_filling'],
    });
    const snapshots = new WritingPracticeExerciseSnapshots(exercises);
    const readPublishedObject = jest.fn(
      options?.readPublishedObject ??
        (async (ref: WritingEmbedChartImageRef) =>
          (ref.kind === 'uploaded_chart' && ref.key === PUBLISHED_KEY) ||
          (ref.kind === 'shared_task1' && ref.key === SHARED_TASK1_KEY)
            ? { contentType: 'image/png' as const, bytes: png }
            : undefined),
    );
    const storage: WritingEmbedChartImageStoragePort = {
      resolveReference(imageUrl, environment) {
        if (environment !== 'sandbox') return undefined;
        const sharedPrefix = 'https://s3.wispace.app/ielts-task1/';
        if (imageUrl.startsWith(sharedPrefix)) {
          const key = imageUrl.slice(sharedPrefix.length);
          return /^[0-9a-f]{16}$/u.test(key)
            ? { kind: 'shared_task1', environment: 'sandbox', key }
            : undefined;
        }
        const prefix = 'https://s3.wispace.app/aihub-sandbox-writing-charts/';
        if (!imageUrl.startsWith(prefix)) return undefined;
        const key = imageUrl.slice(prefix.length);
        if (key === PUBLISHED_KEY) {
          return {
            kind: 'uploaded_chart',
            environment: 'sandbox',
            key,
            assetId: ASSET_ID,
          };
        }
        if (key === REVOKED_KEY) {
          return {
            kind: 'uploaded_chart',
            environment: 'sandbox',
            key,
            assetId: REVOKED_ASSET_ID,
          };
        }
        return undefined;
      },
      readPublishedObject,
    };
    const isRevoked = jest.fn(
      options?.isRevoked ??
        (async (assetId: string) => assetId === REVOKED_ASSET_ID),
    );
    const images = new WritingEmbedChartImage(snapshots, storage, {
      isRevoked,
    });
    const bundle = {
      open: jest.fn(async () => ({ body: Readable.from(['asset']) })),
    };
    const sessions = {
      requireEnabled: jest.fn(),
      isEnabled: () => true,
      find: jest.fn(async (rawToken: string) => {
        if (rawToken === token) return session;
        if (rawToken === otherToken) return otherSession;
        return undefined;
      }),
      unauthorizedSession: () =>
        new AppError({
          code: 'UNAUTHORIZED',
          message: 'Writing embed session is unavailable',
          retryable: false,
        }),
    };
    const limiterCalls: RateLimitRequest[] = [];
    const limiter = {
      consume: jest.fn(async (request: RateLimitRequest) => {
        limiterCalls.push(request);
        return {
          allowed: true,
          standing: { limit: 120, remaining: 119, resetInMs: 1_000 },
        };
      }),
    };
    const builder = Test.createTestingModule({
      controllers: [WritingEmbedController, WritingEmbedSessionImageController],
      providers: [
        { provide: REQUEST_ENVIRONMENT_CONFIG, useValue: httpConfig() },
        { provide: WRITING_EMBED_BUNDLE_STORAGE, useValue: bundle },
        {
          provide: WRITING_EMBED_CONFIG_REPOSITORY,
          useValue: { findByEmbedId: jest.fn(async () => embed) },
        },
        { provide: WritingEmbedSessions, useValue: sessions },
        { provide: WritingEmbedChartImage, useValue: images },
        {
          provide: API_KEY_AUTHENTICATOR,
          useValue: { authenticateByHash: jest.fn(async () => apiKey) },
        },
        {
          provide: END_USER_ERASURE_FENCE,
          useValue: { isFenced: jest.fn(async () => false) },
        },
        { provide: RATE_LIMITER, useValue: limiter },
        {
          provide: METERING_FINALIZER,
          useValue: {
            finalize: jest.fn(async () => 'landed'),
            recordUndeliveredResponse: jest.fn(async () => undefined),
          },
        },
        { provide: APP_FILTER, useClass: HttpExceptionFilter },
        Reflector,
      ],
    });
    if (options?.useRealGuard !== true) {
      builder.overrideGuard(WritingEmbedSessionGuard).useValue({
        canActivate(context: ExecutionContext) {
          const request = context
            .switchToHttp()
            .getRequest<AuthenticatedRequest>();
          const header = request.headers.authorization;
          const raw =
            typeof header === 'string' && header.startsWith('Bearer ')
              ? header.slice(7)
              : '';
          const resolved =
            raw === token
              ? session
              : raw === otherToken
                ? otherSession
                : undefined;
          if (resolved === undefined) throw sessions.unauthorizedSession();
          request.aihubAuth = apiKey;
          request.aihubWritingEmbedSession = resolved;
          return true;
        },
      });
    }
    const moduleRef = await builder.compile();
    const app = await bootImageTestApp(moduleRef, options?.captureLogs);
    return { app, png, bundle, readPublishedObject, isRevoked, limiterCalls };
  }

  it('serves the session exercise chart before the wildcard route without RateLimitGuard and with no token or hash in logs', async () => {
    const written: string[] = [];
    const harness = await createHarness({ captureLogs: written });
    try {
      const response = await harness.app.inject({
        method: 'GET',
        url: `/embed/writing-micro/v1/session/questions/1/image?url=https://evil.example/ignored&exercise_id=${otherSession.exerciseId}`,
        headers: { authorization: `Bearer ${token}` },
      });
      expectServedPng(response, harness.png);
      expect(harness.bundle.open).not.toHaveBeenCalled();
      expect(harness.isRevoked).toHaveBeenCalledWith(ASSET_ID);
      expect(harness.limiterCalls).toEqual([]);
      expect(written.join('')).not.toContain(token);
      expect(written.join('')).not.toContain(session.tokenHash);
      expect(written.join('')).not.toContain(SANDBOX_CHART_URL);
    } finally {
      await harness.app.close();
    }
  });

  it('serves the documented shared ielts-task1 sample without a revocation lookup', async () => {
    const harness = await createHarness();
    try {
      const response = await harness.app.inject({
        method: 'GET',
        url: '/embed/writing-micro/v1/session/questions/3/image',
        headers: { authorization: `Bearer ${token}` },
      });
      expectServedPng(response, harness.png);
      expect(harness.isRevoked).not.toHaveBeenCalled();
      expect(harness.readPublishedObject).toHaveBeenCalledWith(
        {
          kind: 'shared_task1',
          environment: 'sandbox',
          key: SHARED_TASK1_KEY,
        },
        expect.any(AbortSignal),
      );
    } finally {
      await harness.app.close();
    }
  });

  it('returns 404 for missing, invalid, non-bucket, look-alike, traversal, wrong-env, invalid shared keys, and revoked images, and 401 for another owner', async () => {
    const harness = await createHarness();
    try {
      for (const questionNo of [
        '0',
        '01',
        '-1',
        'abc',
        '2',
        '4',
        '5',
        '6',
        '7',
        '8',
        '9',
        '10',
        '11',
        '12',
        '13',
        '99',
      ]) {
        const res = await harness.app.inject({
          method: 'GET',
          url: `/embed/writing-micro/v1/session/questions/${questionNo}/image`,
          headers: { authorization: `Bearer ${token}` },
        });
        expect(res.statusCode).toBe(404);
        expect(res.headers['cache-control']).toBe('no-store');
      }
      expect(harness.isRevoked).toHaveBeenCalledWith(REVOKED_ASSET_ID);
      expect(harness.readPublishedObject).not.toHaveBeenCalled();

      const otherOwner = await harness.app.inject({
        method: 'GET',
        url: '/embed/writing-micro/v1/session/questions/1/image',
        headers: { authorization: `Bearer ${otherToken}` },
      });
      expect(otherOwner.statusCode).toBe(401);
    } finally {
      await harness.app.close();
    }
  });

  it('returns 503 when chart storage is unavailable', async () => {
    const harness = await createHarness({
      readPublishedObject: async () => {
        throw new AppError({
          code: 'WRITING_CHART_STORAGE_UNAVAILABLE',
          message: 'Writing chart storage is unavailable',
          retryable: true,
        });
      },
    });
    try {
      const res = await harness.app.inject({
        method: 'GET',
        url: '/embed/writing-micro/v1/session/questions/1/image',
        headers: { authorization: `Bearer ${token}` },
      });
      expect(res.statusCode).toBe(503);
      expect(res.headers['cache-control']).toBe('no-store');
      expect(res.json<{ error: { code: string } }>().error.code).toBe(
        'WRITING_CHART_STORAGE_UNAVAILABLE',
      );
    } finally {
      await harness.app.close();
    }
  });

  it('enforces only the 120 RPM per-session image limit via the real guard', async () => {
    const harness = await createHarness({ useRealGuard: true });
    try {
      const res = await harness.app.inject({
        method: 'GET',
        url: '/embed/writing-micro/v1/session/questions/1/image',
        headers: { authorization: `Bearer ${token}` },
      });
      expect(res.statusCode).toBe(200);
      expect(harness.limiterCalls).toEqual([
        {
          organizationId: `writing-embed-session-image:${session.tokenHash}`,
          apiKeyId: `writing-embed-session-image:${session.tokenHash}`,
          rateLimitRpm: 120,
        },
      ]);
    } finally {
      await harness.app.close();
    }
  });

  async function createRateLimitHarness(options?: {
    readonly environment?: 'sandbox' | 'production';
    readonly rateLimitRpm?: number;
    readonly sandboxRateLimitRpm?: number;
    readonly keyError?: AppError;
    readonly fenced?: boolean;
    readonly origins?: readonly string[];
    readonly expired?: boolean;
    readonly captureLogs?: string[];
  }) {
    const environment = options?.environment ?? 'sandbox';
    const secondToken = 'c'.repeat(43);
    const firstSession: WritingEmbedSession = {
      ...session,
      environment,
      ...(options?.expired === true ? { expiresAt: new Date(0) } : {}),
    };
    const secondSession: WritingEmbedSession = {
      ...session,
      environment,
      tokenHash: hashOpaqueToken(secondToken),
    };
    const keyForEnv = {
      ...apiKey,
      environment,
      allowedEnvironments: [environment],
      rateLimitRpm: options?.rateLimitRpm ?? 100,
      ...(environment === 'sandbox'
        ? { sandboxRateLimitRpm: options?.sandboxRateLimitRpm ?? 5 }
        : { sandboxRateLimitRpm: undefined }),
    };
    const envEmbed: WritingEmbedConfig = {
      ...embed,
      environment,
      origins: options?.origins ?? embed.origins,
    };
    const fixture = task1Fixture();
    const png = await tinyPng();
    const exercises = new InMemoryWritingPracticeExerciseRepository();
    exercises.insert({
      environment,
      organizationId: firstSession.organizationId,
      endUserId: firstSession.endUserId,
      exerciseId: firstSession.exerciseId,
      sessionId: '33333333-3333-4333-8333-333333333333',
      exerciseIndex: 1,
      meta: fixture.meta,
      exercise: fixture.exercise,
      plannedTypes: ['multiple_choice_single'],
    });
    const snapshots = new WritingPracticeExerciseSnapshots(exercises);
    const storage: WritingEmbedChartImageStoragePort = {
      resolveReference(imageUrl, refEnv) {
        const sharedPrefix = 'https://s3.wispace.app/ielts-task1/';
        if (refEnv !== environment || !imageUrl.startsWith(sharedPrefix)) {
          return undefined;
        }
        const key = imageUrl.slice(sharedPrefix.length);
        return /^[0-9a-f]{16}$/u.test(key)
          ? { kind: 'shared_task1', environment: refEnv, key }
          : undefined;
      },
      readPublishedObject: jest.fn(async () => ({
        contentType: 'image/png' as const,
        bytes: png,
      })),
    };
    const images = new WritingEmbedChartImage(snapshots, storage, {
      isRevoked: jest.fn(async () => false),
    });
    const sessions = {
      requireEnabled: jest.fn(),
      isEnabled: () => true,
      find: jest.fn(async (rawToken: string) => {
        if (rawToken === token) return firstSession;
        if (rawToken === secondToken) return secondSession;
        return undefined;
      }),
      learnerView: jest.fn(async () => ({
        exercise: { meta: fixture.meta, exercise: [] },
        attempts: [],
      })),
      submitAttempt: jest.fn(async () => ({
        attempt_id: 'attempt-limit',
        exercise_id: firstSession.exerciseId,
        completed_at: null,
        server_receipt_time: '2026-12-27T02:00:00.000Z',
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
    const fakeLimiter = createFakeRateLimiter();
    const moduleRef = await Test.createTestingModule({
      controllers: [
        WritingEmbedSessionController,
        WritingEmbedSessionImageController,
      ],
      providers: [
        {
          provide: REQUEST_ENVIRONMENT_CONFIG,
          useValue: httpConfig(environment),
        },
        {
          provide: WRITING_EMBED_CONFIG_REPOSITORY,
          useValue: { findByEmbedId: jest.fn(async () => envEmbed) },
        },
        { provide: WritingEmbedSessions, useValue: sessions },
        { provide: WritingEmbedChartImage, useValue: images },
        {
          provide: API_KEY_AUTHENTICATOR,
          useValue: {
            authenticateByHash: jest.fn(async () => {
              if (options?.keyError !== undefined) throw options.keyError;
              return keyForEnv;
            }),
          },
        },
        {
          provide: END_USER_ERASURE_FENCE,
          useValue: { isFenced: jest.fn(async () => options?.fenced ?? false) },
        },
        { provide: RATE_LIMITER, useValue: fakeLimiter.limiter },
        {
          provide: METERING_FINALIZER,
          useValue: {
            finalize: jest.fn(async () => 'landed'),
            recordUndeliveredResponse: jest.fn(async () => undefined),
          },
        },
        { provide: APP_FILTER, useClass: HttpExceptionFilter },
        Reflector,
      ],
    }).compile();
    const app = await bootImageTestApp(moduleRef, options?.captureLogs);
    return {
      app,
      png,
      firstSession,
      secondSession,
      secondToken,
      keyForEnv,
      fakeLimiter,
    };
  }

  it('serves all ten images from the captured Task 1 fixture when rate_limit_rpm is 5 and counts only the exercise read', async () => {
    const harness = await createRateLimitHarness({
      environment: 'sandbox',
      rateLimitRpm: 5,
      sandboxRateLimitRpm: 5,
    });
    try {
      const exercise = await harness.app.inject({
        method: 'GET',
        url: '/embed/writing-micro/v1/session/exercise',
        headers: { authorization: `Bearer ${token}` },
      });
      expect(exercise.statusCode).toBe(200);

      for (let questionNo = 1; questionNo <= 10; questionNo += 1) {
        const res = await harness.app.inject({
          method: 'GET',
          url: `/embed/writing-micro/v1/session/questions/${questionNo}/image`,
          headers: { authorization: `Bearer ${token}` },
        });
        expectServedPng(res, harness.png);
      }

      expect(harness.fakeLimiter.counts.get(session.organizationId)).toBe(1);
      expect(harness.fakeLimiter.counts.get(`${apiKey.apiKeyId}:embed`)).toBe(
        1,
      );
      expect(
        harness.fakeLimiter.counts.get(`${apiKey.apiKeyId}:api`),
      ).toBeUndefined();
      expect(
        harness.fakeLimiter.counts.get(
          `writing-embed-session:${session.tokenHash}`,
        ),
      ).toBe(1);
      expect(
        harness.fakeLimiter.counts.get(
          `writing-embed-session-image:${session.tokenHash}`,
        ),
      ).toBe(10);
    } finally {
      await harness.app.close();
    }
  });

  it('keeps image requests from consuming the session, Organization, or API-key limits', async () => {
    const harness = await createRateLimitHarness({
      environment: 'sandbox',
      rateLimitRpm: 35,
      sandboxRateLimitRpm: 5,
    });
    try {
      for (let index = 0; index < 120; index += 1) {
        const res = await harness.app.inject({
          method: 'GET',
          url: '/embed/writing-micro/v1/session/questions/1/image',
          headers: { authorization: `Bearer ${token}` },
        });
        expect(res.statusCode).toBe(200);
      }

      expect(
        harness.fakeLimiter.counts.get(session.organizationId),
      ).toBeUndefined();
      expect(
        harness.fakeLimiter.counts.get(`${apiKey.apiKeyId}:embed`),
      ).toBeUndefined();
      expect(
        harness.fakeLimiter.counts.get(`${apiKey.apiKeyId}:api`),
      ).toBeUndefined();
      expect(
        harness.fakeLimiter.counts.get(
          `writing-embed-session:${session.tokenHash}`,
        ),
      ).toBeUndefined();

      for (let index = 0; index < 15; index += 1) {
        const read = await harness.app.inject({
          method: 'GET',
          url: '/embed/writing-micro/v1/session/exercise',
          headers: { authorization: `Bearer ${token}` },
        });
        expect(read.statusCode).toBe(200);
      }
      for (let index = 0; index < 15; index += 1) {
        const submit = await harness.app.inject({
          method: 'POST',
          url: '/embed/writing-micro/v1/session/attempts',
          headers: {
            authorization: `Bearer ${token}`,
            'idempotency-key': `attempt-${index}`,
          },
          payload: { answers: { '1': 'A' } },
        });
        expect(submit.statusCode).toBe(200);
      }
      const thirtyFirstSessionCall = await harness.app.inject({
        method: 'GET',
        url: '/embed/writing-micro/v1/session/exercise',
        headers: { authorization: `Bearer ${token}` },
      });
      expect(thirtyFirstSessionCall.statusCode).toBe(429);

      const apiCalls = await Promise.all(
        Array.from({ length: 6 }, () =>
          harness.fakeLimiter.limiter.consume({
            organizationId: harness.keyForEnv.organizationId,
            apiKeyId: harness.keyForEnv.apiKeyId,
            rateLimitRpm: harness.keyForEnv.rateLimitRpm,
            sandboxRateLimitRpm: 5,
          }),
        ),
      );
      expect(apiCalls.map(({ allowed }) => allowed)).toEqual([
        true,
        true,
        true,
        true,
        true,
        false,
      ]);
    } finally {
      await harness.app.close();
    }
  });

  it.each(['sandbox', 'production'] as const)(
    'limits each session to 120 image requests per minute in %s with 429 Retry-After and gives a second session its own bound',
    async (environment) => {
      const written: string[] = [];
      const harness = await createRateLimitHarness({
        environment,
        rateLimitRpm: 5,
        sandboxRateLimitRpm: 5,
        captureLogs: written,
      });
      try {
        for (let index = 0; index < 120; index += 1) {
          const res = await harness.app.inject({
            method: 'GET',
            url: '/embed/writing-micro/v1/session/questions/1/image',
            headers: { authorization: `Bearer ${token}` },
          });
          expect(res.statusCode).toBe(200);
        }

        const limited = await harness.app.inject({
          method: 'GET',
          url: '/embed/writing-micro/v1/session/questions/1/image',
          headers: { authorization: `Bearer ${token}` },
        });
        expect(limited.statusCode).toBe(429);
        expect(limited.headers['retry-after']).toBe('60');
        expect(limited.json<{ error: { code: string } }>().error.code).toBe(
          'RATE_LIMITED',
        );

        const second = await harness.app.inject({
          method: 'GET',
          url: '/embed/writing-micro/v1/session/questions/1/image',
          headers: { authorization: `Bearer ${harness.secondToken}` },
        });
        expectServedPng(second, harness.png);

        expect(
          harness.fakeLimiter.counts.get(session.organizationId),
        ).toBeUndefined();
        expect(written.join('')).not.toContain(token);
        expect(written.join('')).not.toContain(harness.firstSession.tokenHash);
        expect(written.join('')).not.toContain(harness.secondToken);
        expect(written.join('')).not.toContain(harness.secondSession.tokenHash);
      } finally {
        await harness.app.close();
      }
    },
  );

  it.each([
    ['unknown session', { authToken: 'z'.repeat(43) }, {}],
    ['expired session', { authToken: token }, { expired: true }],
    [
      'revoked creating key',
      { authToken: token },
      {
        keyError: new AppError({
          code: 'UNAUTHORIZED',
          message: 'Authentication is required',
          retryable: false,
        }),
      },
    ],
    [
      'suspended Organization',
      { authToken: token },
      {
        keyError: new AppError({
          code: 'FORBIDDEN',
          message: 'Organization is not active',
          retryable: false,
        }),
      },
    ],
    ['removed origin', { authToken: token }, { origins: [] }],
    ['erasure fence', { authToken: token }, { fenced: true }],
  ])(
    'returns 401 before spending any image limit for %s',
    async (_case, req, options) => {
      const harness = await createRateLimitHarness(options);
      try {
        const res = await harness.app.inject({
          method: 'GET',
          url: '/embed/writing-micro/v1/session/questions/1/image',
          headers: { authorization: `Bearer ${req.authToken}` },
        });
        expect(res.statusCode).toBe(401);
        expect(res.json<{ error: { code: string } }>().error.code).toBe(
          'UNAUTHORIZED',
        );
        expect(harness.fakeLimiter.calls).toEqual([]);
      } finally {
        await harness.app.close();
      }
    },
  );
});
