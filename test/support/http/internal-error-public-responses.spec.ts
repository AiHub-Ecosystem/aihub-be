import type { S3Client } from '@aws-sdk/client-s3';
import { Controller, type ExecutionContext, Get } from '@nestjs/common';
import { APP_FILTER, Reflector } from '@nestjs/core';
import { Test } from '@nestjs/testing';

import { AppError } from '@/common/errors/app-error';
import { REQUEST_ENVIRONMENT_CONFIG } from '@/modules/identity/shared/application/request-environment-config.port';
import type { AuthenticatedRequest } from '@/modules/identity/shared/presentation/user-identity/authenticated-request';
import { HttpExceptionFilter } from '@/modules/metering/public/http-exception-filter';
import { METERING_FINALIZER } from '@/modules/metering/usage-recording/application/ports/metering-finalizer.port';
import { objectStorageBulkheadExhausted } from '@/modules/secrets/infrastructure/seaweedfs-s3-client.factory';
import { WritingEmbedChartImage } from '@/modules/writing/grading/application/embed-session/writing-embed-chart-image';
import type { WritingEmbedSession } from '@/modules/writing/grading/application/embed-session/writing-embed-session.port';
import { WritingEmbedSessions } from '@/modules/writing/grading/application/embed-session/writing-embed-sessions';
import { WRITING_EMBED_BUNDLE_STORAGE } from '@/modules/writing/grading/application/writing-embed-bundle.port';
import { WRITING_EMBED_CONFIG_REPOSITORY } from '@/modules/writing/grading/application/writing-embed-config.port';
import { S3WritingEmbedBundleStorage } from '@/modules/writing/grading/infrastructure/s3-writing-embed-bundle.storage';
import { WritingEmbedSessionImageController } from '@/modules/writing/grading/presentation/embed-session/writing-embed-session-image.controller';
import { WritingEmbedController } from '@/modules/writing/grading/presentation/origins/writing-embed.controller';
import { WritingEmbedSessionGuard } from '@/modules/writing/grading/presentation/writing-embed-session.guard';

import {
  AvatarHarness,
  REQUEST_ID,
} from '../avatar/avatar.controller.spec-support';
import { useTestRuntimeConfiguration } from '../runtime/test-runtime-configuration';
import { bootTestHttpApplication } from './register-test-http-application';

const SAFE_INTERNAL_MESSAGE = 'Internal server error';
const SESSION: WritingEmbedSession = {
  environment: 'sandbox',
  organizationId: 'org_internal_error',
  endUserId: 'learner_internal_error',
  tokenHash: 'ab'.repeat(32),
  apiKeyHash: 'cd'.repeat(32),
  exerciseId: '11111111-1111-4111-8111-111111111111',
  embedId: 'embed_internal_error',
  parentOrigin: 'https://parent.example',
  expiresAt: new Date(Date.now() + 60_000),
};

function expectNoInternalWording(response: { body: string }): void {
  expect(response.body).not.toContain('bulkhead');
  expect(response.body).not.toContain('Object storage');
  expect(response.body).not.toContain('Writing embed bundle');
  expect(response.body).not.toContain('timed out');
  expect(response.body).not.toContain('object_storage:');
  expect(response.body).not.toContain('raw storage');
}

function httpConfig() {
  return useTestRuntimeConfiguration({
    NODE_ENV: 'test',
    AIHUB_RUNTIME_DATABASE_SCOPE: 'sandbox',
    AIHUB_SANDBOX_HOST: 'sandbox.test',
    AIHUB_WRITING_EMBED_SESSIONS_ENABLED: 'true',
  });
}

async function bootEmbedApp(
  bundle: unknown,
  images: unknown = {
    getQuestionImage: jest.fn(),
    notFound: () =>
      new AppError({
        code: 'NOT_FOUND',
        message: 'Writing embed question image was not found',
        retryable: false,
      }),
  },
): Promise<Awaited<ReturnType<typeof bootTestHttpApplication>>> {
  const builder = Test.createTestingModule({
    controllers: [WritingEmbedController, WritingEmbedSessionImageController],
    providers: [
      { provide: REQUEST_ENVIRONMENT_CONFIG, useValue: httpConfig() },
      {
        provide: WRITING_EMBED_CONFIG_REPOSITORY,
        useValue: { findByEmbedId: jest.fn(async () => undefined) },
      },
      { provide: WRITING_EMBED_BUNDLE_STORAGE, useValue: bundle },
      {
        provide: WritingEmbedSessions,
        useValue: {
          isEnabled: () => true,
          unauthorizedSession: () =>
            new AppError({
              code: 'UNAUTHORIZED',
              message: 'Writing embed session is unavailable',
              retryable: false,
            }),
        },
      },
      { provide: WritingEmbedChartImage, useValue: images },
      { provide: METERING_FINALIZER, useValue: { finalize: jest.fn() } },
      { provide: APP_FILTER, useClass: HttpExceptionFilter },
      Reflector,
    ],
  });
  builder.overrideGuard(WritingEmbedSessionGuard).useValue({
    canActivate(context: ExecutionContext) {
      const request = context.switchToHttp().getRequest<AuthenticatedRequest>();
      request.aihubWritingEmbedSession = SESSION;
      return true;
    },
  });
  return bootTestHttpApplication(await builder.compile());
}

@Controller('internal-error-boundary')
class InternalErrorBoundaryController {
  @Get()
  fail(): never {
    throw objectStorageBulkheadExhausted();
  }
}

describe('public INTERNAL_ERROR responses', () => {
  it('returns safe text for direct AppError serialization and over HTTP', async () => {
    const error = new AppError({
      code: 'INTERNAL_ERROR',
      message: 'raw storage response: capacity exhausted',
      retryable: false,
      diagnostic: 'object_storage:bulkhead_exhausted',
      cause: new Error('object storage bulkhead exhausted'),
    });
    expect(error.toEnvelope('req-direct')).toEqual({
      error: {
        code: 'INTERNAL_ERROR',
        message: SAFE_INTERNAL_MESSAGE,
        request_id: 'req-direct',
        retryable: false,
      },
    });

    const moduleRef = await Test.createTestingModule({
      controllers: [InternalErrorBoundaryController],
      providers: [
        { provide: METERING_FINALIZER, useValue: { finalize: jest.fn() } },
        { provide: APP_FILTER, useClass: HttpExceptionFilter },
        Reflector,
      ],
    }).compile();
    const app = await bootTestHttpApplication(moduleRef);
    try {
      const response = await app.inject({
        method: 'GET',
        url: '/internal-error-boundary',
      });
      expect(response.statusCode).toBe(500);
      expect(response.json()).toMatchObject({
        error: {
          code: 'INTERNAL_ERROR',
          message: SAFE_INTERNAL_MESSAGE,
          retryable: false,
        },
      });
      expect(
        typeof (response.json() as { error: { request_id?: unknown } }).error
          .request_id,
      ).toBe('string');
      expectNoInternalWording(response);
    } finally {
      await app.close();
    }
  });

  it('hides a shared S3 bulkhead refusal on the public Writing embed bundle asset route', async () => {
    const app = await bootEmbedApp({
      open: jest.fn(async () => {
        throw objectStorageBulkheadExhausted();
      }),
    });
    try {
      const response = await app.inject({
        method: 'GET',
        url: '/embed/writing-micro/v1/app.js',
      });
      expect(response.statusCode).toBe(500);
      expect(response.json()).toMatchObject({
        error: {
          code: 'INTERNAL_ERROR',
          message: SAFE_INTERNAL_MESSAGE,
          retryable: false,
        },
      });
      expectNoInternalWording(response);
    } finally {
      await app.close();
    }
  });

  it('hides a Writing embed bundle read timeout and keeps retryability on the public asset route', async () => {
    const client = {
      send: jest.fn(() => new Promise(() => undefined)),
    } as unknown as S3Client;
    const bundle = new S3WritingEmbedBundleStorage(client, 'embed', '1.3.0', {
      readTimeoutMs: 20,
    });
    const app = await bootEmbedApp(bundle);
    try {
      const response = await app.inject({
        method: 'GET',
        url: '/embed/writing-micro/v1/app.js',
      });
      expect(response.statusCode).toBe(500);
      expect(response.json()).toMatchObject({
        error: {
          code: 'INTERNAL_ERROR',
          message: SAFE_INTERNAL_MESSAGE,
          retryable: true,
        },
      });
      expectNoInternalWording(response);
    } finally {
      await app.close();
    }
  });

  it('hides a shared S3 bulkhead refusal on the public Writing embed session question-image route', async () => {
    const app = await bootEmbedApp(
      { open: jest.fn() },
      {
        getQuestionImage: jest.fn(async () => {
          throw objectStorageBulkheadExhausted();
        }),
        notFound: () =>
          new AppError({
            code: 'NOT_FOUND',
            message: 'Writing embed question image was not found',
            retryable: false,
          }),
      },
    );
    try {
      const response = await app.inject({
        method: 'GET',
        url: '/embed/writing-micro/v1/session/questions/1/image',
        headers: { authorization: 'Bearer token' },
      });
      expect(response.statusCode).toBe(500);
      expect(response.json()).toMatchObject({
        error: {
          code: 'INTERNAL_ERROR',
          message: SAFE_INTERNAL_MESSAGE,
          retryable: false,
        },
      });
      expectNoInternalWording(response);
    } finally {
      await app.close();
    }
  });

  describe('Avatar upload completion', () => {
    const harness = new AvatarHarness();

    beforeAll(() => harness.init());
    afterAll(() => harness.close());
    beforeEach(() => harness.reset());

    it('hides a shared S3 bulkhead refusal and keeps the request id', async () => {
      const { assetId } = await harness.uploadedAsset();
      const spy = jest
        .spyOn(harness.storage, 'readStagingObject')
        .mockRejectedValueOnce(objectStorageBulkheadExhausted());
      try {
        const response = await harness.complete(assetId);
        expect(response.statusCode).toBe(500);
        expect(response.json()).toMatchObject({
          error: {
            code: 'INTERNAL_ERROR',
            message: SAFE_INTERNAL_MESSAGE,
            request_id: REQUEST_ID,
            retryable: false,
          },
        });
        expectNoInternalWording(response);
      } finally {
        spy.mockRestore();
      }
    });
  });
});
