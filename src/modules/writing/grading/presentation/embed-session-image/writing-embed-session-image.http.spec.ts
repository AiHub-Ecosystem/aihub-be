import { Readable } from 'node:stream';

import type { ExecutionContext } from '@nestjs/common';
import { APP_FILTER, Reflector } from '@nestjs/core';
import {
  FastifyAdapter,
  type NestFastifyApplication,
} from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import sharp from 'sharp';

import { TASK1_SAMPLE_IMAGE_URL } from '@/catalog/operations/operation-catalog';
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
import { WritingEmbedSessionImageController } from '@/modules/writing/grading/presentation/embed-session-image/writing-embed-session-image.controller';
import { WritingEmbedSessionGuard } from '@/modules/writing/grading/presentation/writing-embed-session.guard';
import { WritingEmbedController } from '@/modules/writing/grading/presentation/writing-embed.controller';
import { InMemoryWritingPracticeExerciseRepository } from '@/modules/writing/grading/testing/in-memory-writing-practice-exercise.repository';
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

function httpConfig() {
  return useTestRuntimeConfiguration({
    NODE_ENV: 'test',
    AIHUB_RUNTIME_DATABASE_SCOPE: 'sandbox',
    AIHUB_SANDBOX_HOST: 'sandbox.test',
    AIHUB_WRITING_EMBED_SESSIONS_ENABLED: 'true',
  });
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
        RateLimitGuard,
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
    const app =
      options?.captureLogs === undefined
        ? await bootTestHttpApplication(moduleRef)
        : moduleRef.createNestApplication<NestFastifyApplication>(
            new FastifyAdapter({
              ...createRequestLogging(
                { write: (line) => options.captureLogs?.push(line) },
                'info',
              ),
              ...createAppFastifyErrorOptions(writeRequestCompletion),
              genReqId: () => generateRequestId(),
            }),
            { bufferLogs: true },
          );
    if (options?.captureLogs !== undefined) {
      registerTestHttpApplication(app);
      await app.init();
      await app.getHttpAdapter().getInstance().ready();
    }
    return { app, png, bundle, readPublishedObject, isRevoked, limiterCalls };
  }

  it('serves the session exercise chart before the wildcard route with Sandbox embed rate-limit metadata and no token in logs', async () => {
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
      expect(harness.limiterCalls).toEqual([
        {
          organizationId: session.organizationId,
          apiKeyId: apiKey.apiKeyId,
          rateLimitRpm: apiKey.rateLimitRpm,
          sandboxRateLimitRpm: 120,
          sandboxBucket: 'embed',
        },
      ]);
      expect(written.join('')).not.toContain(token);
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

  it('enforces the 30 RPM per-session limit before the 120 RPM Sandbox embed limit via the real guard', async () => {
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
          organizationId: `writing-embed-session:${session.tokenHash}`,
          apiKeyId: `writing-embed-session:${session.tokenHash}`,
          rateLimitRpm: 30,
        },
        {
          organizationId: session.organizationId,
          apiKeyId: apiKey.apiKeyId,
          rateLimitRpm: apiKey.rateLimitRpm,
          sandboxRateLimitRpm: 120,
          sandboxBucket: 'embed',
        },
      ]);
    } finally {
      await harness.app.close();
    }
  });
});
