import {
  FastifyAdapter,
  type NestFastifyApplication,
} from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import { Value } from '@sinclair/typebox/value';
import sharp from 'sharp';
import { MockAgent } from 'undici/index.js';

import { AppModule } from '@/app.module';
import { AppError } from '@/common/errors/app-error';
import { generateRequestId } from '@/common/request-context/request-id';
import {
  WritingChartAssetResponseSchema,
  WritingChartUploadGrantResponseSchema,
} from '@/contracts/writing/chart-upload';
import { CONCURRENCY_LIMITER } from '@/modules/gateway/admission/application/concurrency-limiter.port';
import { GRADED_ADMISSION } from '@/modules/gateway/admission/application/graded-admission.port';
import { OPERATION_SUSPENSION } from '@/modules/gateway/admission/application/operation-suspension.port';
import { RATE_LIMITER } from '@/modules/gateway/admission/application/rate-limiter.port';
import { SANDBOX_DISPATCH_BUDGET } from '@/modules/gateway/admission/application/sandbox-dispatch-budget.port';
import { DownstreamHttpClient } from '@/modules/gateway/dispatch/infrastructure/http/downstream-http.client';
import { IDEMPOTENCY_REPOSITORY } from '@/modules/idempotency/application/idempotency-repository.port';
import { InMemoryIdempotencyRepository } from '@/modules/idempotency/testing/in-memory-idempotency.repository';
import {
  API_KEY_AUTHENTICATOR,
  type ApiKeyAuthenticatorPort,
} from '@/modules/identity/api-keys/application/authentication/api-key-authenticator.port';
import {
  USER_IDENTITY_RESOLVER,
  type UserIdentityResolverPort,
} from '@/modules/identity/user-assertions/application/user-identity-resolver.port';
import { DISPATCH_ATTEMPT_RECORD } from '@/modules/metering/public/dispatch-attempts';
import { noOpDispatchAttemptRecord } from '@/modules/metering/testing/no-op-dispatch-attempt-record';
import { WRITING_CHART_MAX_BYTES } from '@/modules/writing/chart-uploads/application/upload/writing-chart-upload.policy';
import {
  WRITING_CHART_UPLOAD_CLOCK,
  WRITING_CHART_UPLOAD_REPOSITORY,
  WRITING_CHART_UPLOAD_STORAGE,
  type WritingChartUploadRepositoryPort,
  type WritingChartUploadStoragePort,
} from '@/modules/writing/chart-uploads/application/upload/writing-chart-upload.port';
import {
  type WritingChartAsset,
  type WritingChartContentType,
  type WritingChartEnvironment,
  type WritingChartUploadIntent,
  isWritingChartContentType,
} from '@/modules/writing/chart-uploads/domain/writing-chart-upload';

import { fixtureJson } from '../support/fixtures/json-fixtures';
import { registerTestHttpApplication } from '../support/http/register-test-http-application';
import { overrideOpenEndUserErasureFence } from '../support/privacy/end-user-erasure-fence.testing';

const task1 = fixtureJson('ai-writing', 'grade-task1.request.json') as {
  question: string;
  url: string;
  topic: string;
  essay: string;
};

function uploadGrant(response: { json(): unknown }) {
  return Value.Parse(WritingChartUploadGrantResponseSchema, response.json());
}

function chartAsset(response: { json(): unknown }) {
  return Value.Parse(WritingChartAssetResponseSchema, response.json());
}

function rawResponseFixture(): unknown {
  return fixtureJson('ai-writing', 'grade-task1.response.json');
}

const VALID_CHART_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAADElEQVQImWP4//8/AAX+Av5Y8msOAAAAAElFTkSuQmCC',
  'base64',
);

function chartBytes() {
  return {
    bytes: new Uint8Array(VALID_CHART_PNG),
    byteSize: VALID_CHART_PNG.length,
  };
}

async function compressedWebpWithOversizedSanitizedOutput() {
  const width = 2_200;
  const height = 2_200;
  const pixels = Buffer.alloc(width * height * 3);
  let state = 123_456_789;
  for (let index = 0; index < pixels.length; index += 1) {
    state = (1_664_525 * state + 1_013_904_223) >>> 0;
    pixels[index] = state >>> 24;
  }
  return sharp(pixels, { raw: { width, height, channels: 3 } })
    .webp({ quality: 15, effort: 0 })
    .toBuffer();
}

class FakeRepository implements WritingChartUploadRepositoryPort {
  /** Fails the next markPublished after the object was written. */
  failNextMark = false;
  private readonly publicationStartedAt = new Map<string, Date>();
  readonly rows = new Map<
    string,
    WritingChartUploadIntent | WritingChartAsset
  >();

  async createIntent(intent: WritingChartUploadIntent) {
    const recent = [...this.rows.values()].filter(
      (row) =>
        row.organizationId === intent.organizationId &&
        row.createdAt.getTime() > intent.createdAt.getTime() - 60 * 60 * 1000,
    );
    if (recent.length >= 5) return false;
    this.rows.set(intent.assetId, intent);
    return true;
  }

  async findUpload(owner: {
    readonly assetId: string;
    readonly organizationId: string;
    readonly endUserId: string;
    readonly environment: WritingChartEnvironment;
  }) {
    const row = this.rows.get(owner.assetId);
    if (
      row === undefined ||
      row.organizationId !== owner.organizationId ||
      row.endUserId !== owner.endUserId ||
      row.environment !== owner.environment
    )
      return { kind: 'missing' as const };
    return row.status === 'published'
      ? { kind: 'asset' as const, asset: row }
      : { kind: 'intent' as const, intent: row as WritingChartUploadIntent };
  }

  async rejectIntent(
    owner: Parameters<WritingChartUploadRepositoryPort['rejectIntent']>[0],
  ) {
    const found = await this.findUpload(owner);
    if (found.kind === 'intent' && found.intent.status === 'open') {
      this.rows.set(owner.assetId, { ...found.intent, status: 'rejected' });
    }
  }

  async beginPublication(input: {
    readonly owner: Parameters<
      WritingChartUploadRepositoryPort['findUpload']
    >[0];
    readonly now: Date;
  }): Promise<
    | 'published'
    | 'limited'
    | 'in_progress'
    | 'missing'
    | {
        readonly kind: 'started';
        readonly reservationId: string;
        readonly publishedKey: string;
        readonly generationKey: string;
      }
  > {
    const found = await this.findUpload(input.owner);
    if (found.kind === 'asset') return 'published';
    if (
      found.kind !== 'intent' ||
      !['open', 'publishing'].includes(found.intent.status) ||
      found.intent.expiresAt <= input.now
    )
      return 'missing';
    if (found.intent.status === 'publishing') return 'in_progress';
    const recent = [...this.rows.values()].filter(
      (row) =>
        row.organizationId === input.owner.organizationId &&
        (row.status === 'publishing' ||
          (row.status === 'published' &&
            row.publishedAt.getTime() > input.now.getTime() - 60 * 60 * 1000)),
    );
    if (recent.length >= 5) return 'limited';
    this.rows.set(found.intent.assetId, {
      ...found.intent,
      status: 'publishing',
    });
    this.publicationStartedAt.set(found.intent.assetId, input.now);
    const generationKey = `${found.intent.publishedKey}/test-generation`;
    return {
      kind: 'started',
      reservationId: generationKey,
      publishedKey: found.intent.publishedKey,
      generationKey,
    };
  }

  async markPublished(input: {
    readonly owner: Parameters<
      WritingChartUploadRepositoryPort['findUpload']
    >[0];
    readonly now: Date;
    readonly publicationStartedAt: Date;
    readonly imageUrl: string;
  }) {
    if (this.failNextMark) {
      this.failNextMark = false;
      throw new Error('database unavailable');
    }
    const found = await this.findUpload(input.owner);
    if (
      found.kind !== 'intent' ||
      found.intent.status !== 'publishing' ||
      this.publicationStartedAt.get(input.owner.assetId)?.getTime() !==
        input.publicationStartedAt.getTime()
    )
      return undefined;
    const asset: WritingChartAsset = {
      ...found.intent,
      status: 'published',
      publishedAt: input.now,
      retentionExpiresAt: new Date(input.now.getTime() + 24 * 60 * 60 * 1000),
      imageUrl: input.imageUrl,
    };
    this.rows.set(asset.assetId, asset);
    this.publicationStartedAt.delete(asset.assetId);
    return asset;
  }

  async releasePublication(
    owner: Parameters<WritingChartUploadRepositoryPort['findUpload']>[0],
    publicationStartedAt: Date,
  ) {
    const found = await this.findUpload(owner);
    if (
      found.kind === 'intent' &&
      found.intent.status === 'publishing' &&
      this.publicationStartedAt.get(owner.assetId)?.getTime() ===
        publicationStartedAt.getTime()
    ) {
      this.rows.set(owner.assetId, { ...found.intent, status: 'open' });
      this.publicationStartedAt.delete(owner.assetId);
    }
  }

  async cleanupCandidates() {
    return [];
  }
  async removeCleanupCandidate() {
    return false;
  }
}

class FakeStorage implements WritingChartUploadStoragePort {
  readonly uploads: string[] = [];
  readonly published: string[] = [];
  readonly deletedStaging: string[] = [];
  readonly deletedPublished: string[] = [];
  activeInspections = 0;
  maxConcurrentInspections = 0;
  inspectionDelayMs = 0;
  readonly objects = new Map<
    string,
    {
      readonly contentType: string;
      readonly byteSize: number;
      readonly bytes: Uint8Array;
    }
  >();

  async createUploadUrl(input: {
    readonly stagingKey: string;
    readonly contentType: WritingChartContentType;
    readonly byteSize: number;
  }) {
    this.uploads.push(input.stagingKey);
    return {
      url: `https://s3.wispace.app/private/${input.stagingKey}?signature=opaque`,
      fields: { 'Content-Type': input.contentType },
      expiresAt: new Date('2026-10-14T00:05:00.000Z'),
    };
  }

  async inspectObject(
    input: { readonly stagingKey: string },
    _signal?: AbortSignal,
  ): ReturnType<WritingChartUploadStoragePort['inspectObject']> {
    this.activeInspections += 1;
    this.maxConcurrentInspections = Math.max(
      this.maxConcurrentInspections,
      this.activeInspections,
    );
    try {
      if (this.inspectionDelayMs > 0) {
        // real-timer-ok: the real HTTP upload stream must overlap delayed inspection
        await new Promise((resolve) =>
          setTimeout(resolve, this.inspectionDelayMs),
        );
      }
      const found = this.objects.get(input.stagingKey);
      if (found === undefined) return undefined;
      return {
        ...found,
        contentType: isWritingChartContentType(found.contentType)
          ? found.contentType
          : undefined,
      };
    } finally {
      this.activeInspections -= 1;
    }
  }

  async publishObject(input: {
    readonly publishedKey: string;
    readonly bytes: Uint8Array;
  }): Promise<void> {
    this.published.push(input.publishedKey);
    this.publishedObjects.set(input.publishedKey, input.bytes);
  }

  readonly publishedObjects = new Map<string, Uint8Array>();

  publicUrl(input: { readonly publishedKey: string }) {
    return `https://charts.example.net/${input.publishedKey}`;
  }

  async deleteStagingObject(input: { readonly stagingKey: string }) {
    this.deletedStaging.push(input.stagingKey);
    this.objects.delete(input.stagingKey);
  }

  async deletePublishedObject(input: { readonly publishedKey: string }) {
    this.deletedPublished.push(input.publishedKey);
  }

  upload(
    stagingKey: string,
    input: ReturnType<typeof chartBytes> = chartBytes(),
    contentType: WritingChartContentType = 'image/png',
  ) {
    this.objects.set(stagingKey, {
      contentType,
      byteSize: input.byteSize,
      bytes: input.bytes,
    });
  }
}

describe('Writing Task 1 chart upload HTTP flow', () => {
  let app: NestFastifyApplication;
  let mockAgent: MockAgent;
  let repository: FakeRepository;
  let storage: FakeStorage;
  let currentTime = new Date('2026-10-14T00:00:00.000Z');
  const oldEnvironment = {
    nodeEnv: process.env['NODE_ENV'],
    databaseScope: process.env['AIHUB_RUNTIME_DATABASE_SCOPE'],
    sandboxHost: process.env['AIHUB_SANDBOX_HOST'],
    writingUrl: process.env['DOWNSTREAM_AI_WRITING_URL'],
    writingToken: process.env['DOWNSTREAM_AI_WRITING_TOKEN'],
  };

  beforeAll(async () => {
    process.env['NODE_ENV'] = 'test';
    process.env['AIHUB_RUNTIME_DATABASE_SCOPE'] = 'sandbox';
    process.env['AIHUB_SANDBOX_HOST'] = 'sandbox.test';
    process.env['DOWNSTREAM_AI_WRITING_URL'] = 'https://ai-writing.test';
    process.env['DOWNSTREAM_AI_WRITING_TOKEN'] = 'writing-token';
    mockAgent = new MockAgent();
    mockAgent.disableNetConnect();
    const authenticator: ApiKeyAuthenticatorPort = {
      authenticate: async ({ environment, value }) => ({
        organizationId:
          value === 'other-org' ? 'org_other' : 'org_chart_upload',
        apiKeyId: 'ak_chart_upload',
        environment: value === 'other-environment' ? 'production' : environment,
        scopes: value === 'scope-less' ? [] : ['writing.grade'],
        rateLimitRpm: 600,
        maxConcurrent: 20,
        monthlyRequestQuota: null,
        hardStopOnQuota: false,
        allowedEnvironments: [environment],
      }),
      authenticateByHash: async () => {
        throw new Error('authenticateByHash is not used in this spec');
      },
    };
    const identities: UserIdentityResolverPort = {
      resolve: async ({ organizationId, value, generate }) => ({
        userId: value ?? generate(),
        organizationId,
        scopes: [],
        mode: 'declared_id',
      }),
    };
    repository = new FakeRepository();
    storage = new FakeStorage();
    const moduleRef = await overrideOpenEndUserErasureFence(
      Test.createTestingModule({ imports: [AppModule] }),
    )
      .overrideProvider(API_KEY_AUTHENTICATOR)
      .useValue(authenticator)
      .overrideProvider(USER_IDENTITY_RESOLVER)
      .useValue(identities)
      .overrideProvider(RATE_LIMITER)
      .useValue({ consume: async () => ({ allowed: true }) })
      .overrideProvider(GRADED_ADMISSION)
      .useValue({ consume: async () => ({ stage: 'admitted' }) })
      .overrideProvider(CONCURRENCY_LIMITER)
      .useValue({
        acquire: async () => ({
          allowed: true,
          lease: { release: async () => undefined },
        }),
      })
      .overrideProvider(WRITING_CHART_UPLOAD_REPOSITORY)
      .useValue(repository)
      .overrideProvider(WRITING_CHART_UPLOAD_STORAGE)
      .useValue(storage)
      .overrideProvider(WRITING_CHART_UPLOAD_CLOCK)
      .useValue(() => new Date(currentTime))
      .overrideProvider(DownstreamHttpClient)
      .useValue(new DownstreamHttpClient('https://ai-writing.test', mockAgent))
      .overrideProvider(IDEMPOTENCY_REPOSITORY)
      .useValue(new InMemoryIdempotencyRepository())
      .overrideProvider(DISPATCH_ATTEMPT_RECORD)
      .useValue(noOpDispatchAttemptRecord)
      .overrideProvider(OPERATION_SUSPENSION)
      .useValue({ isSuspended: async () => false })
      .overrideProvider(SANDBOX_DISPATCH_BUDGET)
      .useValue({ reserve: async () => true, release: async () => {} })
      .compile();
    app = moduleRef.createNestApplication<NestFastifyApplication>(
      new FastifyAdapter({ genReqId: () => generateRequestId() }),
    );
    registerTestHttpApplication(app);
    const fastify = app.getHttpAdapter().getInstance();
    await app.init();
    await fastify.ready();
  });

  afterAll(async () => {
    await app.close();
    if (oldEnvironment.nodeEnv === undefined) delete process.env['NODE_ENV'];
    else process.env['NODE_ENV'] = oldEnvironment.nodeEnv;
    if (oldEnvironment.databaseScope === undefined)
      delete process.env['AIHUB_RUNTIME_DATABASE_SCOPE'];
    else
      process.env['AIHUB_RUNTIME_DATABASE_SCOPE'] =
        oldEnvironment.databaseScope;
    if (oldEnvironment.sandboxHost === undefined)
      delete process.env['AIHUB_SANDBOX_HOST'];
    else process.env['AIHUB_SANDBOX_HOST'] = oldEnvironment.sandboxHost;
    if (oldEnvironment.writingUrl === undefined)
      delete process.env['DOWNSTREAM_AI_WRITING_URL'];
    else process.env['DOWNSTREAM_AI_WRITING_URL'] = oldEnvironment.writingUrl;
    if (oldEnvironment.writingToken === undefined)
      delete process.env['DOWNSTREAM_AI_WRITING_TOKEN'];
    else
      process.env['DOWNSTREAM_AI_WRITING_TOKEN'] = oldEnvironment.writingToken;
  });

  beforeEach(() => {
    currentTime = new Date('2026-10-14T00:00:00.000Z');
    repository.rows.clear();
    storage.uploads.length = 0;
    storage.published.length = 0;
    storage.deletedStaging.length = 0;
    storage.objects.clear();
    storage.publishedObjects.clear();
    storage.maxConcurrentInspections = 0;
    storage.inspectionDelayMs = 0;
  });

  const headers = (identity = 'learner-42', key = 'valid-key') => ({
    host: 'sandbox.test',
    'x-api-key': key,
    'x-user-identity': identity,
  });

  it('requires the grading scope and the same User Identity header before creating an intent', async () => {
    const missingKey = await app.inject({
      method: 'POST',
      url: '/v1/ielts/writing/task1/chart-uploads',
      headers: { host: 'sandbox.test' },
      payload: { content_type: 'image/png', byte_size: chartBytes().byteSize },
    });
    const noScope = await app.inject({
      method: 'POST',
      url: '/v1/ielts/writing/task1/chart-uploads',
      headers: headers('learner-42', 'scope-less'),
      payload: { content_type: 'image/png', byte_size: chartBytes().byteSize },
    });
    const noIdentity = await app.inject({
      method: 'POST',
      url: '/v1/ielts/writing/task1/chart-uploads',
      headers: { host: 'sandbox.test', 'x-api-key': 'valid-key' },
      payload: { content_type: 'image/png', byte_size: chartBytes().byteSize },
    });
    expect(missingKey.statusCode).toBe(401);
    expect(noScope.statusCode).toBe(403);
    expect(noIdentity.statusCode).toBe(401);
    expect(repository.rows.size).toBe(0);
    expect(storage.uploads).toEqual([]);
  });

  it('keeps the intent open when the request deadline interrupts storage verification', async () => {
    const created = await app.inject({
      method: 'POST',
      url: '/v1/ielts/writing/task1/chart-uploads',
      headers: headers(),
      payload: { content_type: 'image/png', byte_size: chartBytes().byteSize },
    });
    const assetId = uploadGrant(created).data.asset_id;
    const timeout = jest
      .spyOn(AbortSignal, 'timeout')
      .mockReturnValue(
        AbortSignal.abort(new DOMException('expired', 'TimeoutError')),
      );
    const inspect = jest
      .spyOn(storage, 'inspectObject')
      .mockImplementation(async (_input, signal) => {
        if (signal?.aborted === true)
          throw new AppError({
            code: 'WRITING_CHART_STORAGE_UNAVAILABLE',
            message: 'Storage unavailable',
            retryable: true,
          });
        throw new Error('caller deadline did not reach storage');
      });
    try {
      const response = await app.inject({
        method: 'POST',
        url: `/v1/ielts/writing/task1/chart-uploads/${assetId}/complete`,
        headers: headers(),
      });
      expect(response.statusCode).toBe(503);
      expect(repository.rows.get(assetId)?.status).toBe('open');
      expect(storage.published).toEqual([]);
    } finally {
      timeout.mockRestore();
      inspect.mockRestore();
    }
  });

  it.each([
    ['v1', 'v2'],
    ['v2', 'v1'],
  ])(
    'shares one chart publication from %s with %s and preserves ownership',
    async (createdMajor, completedMajor) => {
      const created = await app.inject({
        method: 'POST',
        url: `/${createdMajor}/ielts/writing/task1/chart-uploads`,
        headers: headers(),
        payload: {
          content_type: 'image/png',
          byte_size: chartBytes().byteSize,
        },
      });
      expect(created.statusCode).toBe(201);
      const assetId = uploadGrant(created).data.asset_id;
      const intent = repository.rows.get(assetId);
      if (intent === undefined) throw new Error('Chart intent is missing');
      storage.upload(intent.stagingKey);
      const base = `/${completedMajor}/ielts/writing/task1/chart-uploads/${assetId}`;
      for (const foreign of [
        headers('another-user'),
        headers('learner-42', 'other-org'),
        headers('learner-42', 'other-environment'),
      ]) {
        const refused = await app.inject({
          method: 'POST',
          url: `${base}/complete`,
          headers: foreign,
        });
        expect(refused.statusCode).toBe(404);
      }
      const refreshed = await app.inject({
        method: 'POST',
        url: `${base}/refresh`,
        headers: headers(),
      });
      expect(refreshed.statusCode).toBe(200);
      expect(uploadGrant(refreshed).data.asset_id).toBe(assetId);
      const completed = await app.inject({
        method: 'POST',
        url: `${base}/complete`,
        headers: headers(),
      });
      expect(completed.statusCode).toBe(200);
      expect(completed.headers['cache-control']).toBe('no-store');
      const replay = await app.inject({
        method: 'POST',
        url: `/${createdMajor}/ielts/writing/task1/chart-uploads/${assetId}/complete`,
        headers: headers(),
      });
      expect(replay.statusCode).toBe(200);
      expect(chartAsset(replay).data).toEqual(chartAsset(completed).data);
      expect(storage.published).toHaveLength(1);
    },
  );

  it('creates, privately uploads, verifies, publishes, and grades using the returned URL', async () => {
    const create = await app.inject({
      method: 'POST',
      url: '/v1/ielts/writing/task1/chart-uploads',
      headers: headers(),
      payload: { content_type: 'image/png', byte_size: chartBytes().byteSize },
    });
    expect(create.statusCode).toBe(201);
    expect(create.headers['cache-control']).toBe('no-store');
    const grant = uploadGrant(create).data;
    expect(grant).toMatchObject({
      method: 'POST',
      fields: { 'Content-Type': 'image/png' },
    });
    const intent = repository.rows.get(
      grant.asset_id,
    ) as WritingChartUploadIntent;
    expect(intent).toMatchObject({
      organizationId: 'org_chart_upload',
      endUserId: 'learner-42',
      environment: 'sandbox',
      status: 'open',
    });
    storage.upload(intent.stagingKey);

    const wrongOwner = await app.inject({
      method: 'POST',
      url: `/v1/ielts/writing/task1/chart-uploads/${grant.asset_id}/complete`,
      headers: headers('learner-other'),
    });
    expect(wrongOwner.statusCode).toBe(404);
    expect(storage.published).toEqual([]);
    const stagedBytes = storage.objects.get(intent.stagingKey)?.bytes;
    if (stagedBytes === undefined) throw new Error('staged chart is missing');

    const complete = await app.inject({
      method: 'POST',
      url: `/v1/ielts/writing/task1/chart-uploads/${grant.asset_id}/complete`,
      headers: headers(),
    });
    expect(complete.statusCode).toBe(200);
    const completedAsset = chartAsset(complete).data;
    const imageUrl = completedAsset.image_url;
    expect(imageUrl).toBe(`https://charts.example.net/${intent.publishedKey}`);
    expect(completedAsset.expires_at).toBe('2026-10-15T00:00:00.000Z');
    expect(storage.published).toEqual([intent.publishedKey]);
    const publishedBytes = storage.publishedObjects.get(intent.publishedKey);
    expect(publishedBytes).toBeInstanceOf(Buffer);
    expect(publishedBytes).not.toBe(stagedBytes);
    expect(storage.deletedStaging).toEqual([intent.stagingKey]);

    const pool = mockAgent.get('https://ai-writing.test');
    pool
      .intercept({
        method: 'POST',
        path: '/v1/grading-feedback-task1',
        body: JSON.stringify({
          question: task1.question,
          topic: task1.topic,
          essay: task1.essay,
          url: imageUrl,
        }),
        // ADR-0289: the configured legacy token is never sent.
        headers: (headers: Record<string, string>) =>
          headers['authorization'] === undefined,
      })
      .reply(200, rawResponseFixture);
    const grade = await app.inject({
      method: 'POST',
      url: '/v1/ielts/writing/task1/grade',
      headers: {
        ...headers(),
        'idempotency-key': '00000000-0000-4000-8000-000000000001',
      },
      payload: {
        question: task1.question,
        chart_type: task1.topic,
        essay: task1.essay,
        image_url: imageUrl,
      },
    });
    expect(grade.json<unknown>()).toMatchObject({
      data: { overall_band: 7 },
    });
  });

  it('rejects bytes that do not match the declared content before publishing', async () => {
    const create = await app.inject({
      method: 'POST',
      url: '/v1/ielts/writing/task1/chart-uploads',
      headers: headers(),
      payload: { content_type: 'image/png', byte_size: chartBytes().byteSize },
    });
    const assetId = uploadGrant(create).data.asset_id;
    const intent = repository.rows.get(assetId) as WritingChartUploadIntent;
    const invalidImage = new Uint8Array(chartBytes().byteSize).fill(0x20);
    invalidImage.set(new TextEncoder().encode('<html>not an image</html>'));
    storage.upload(intent.stagingKey, {
      bytes: invalidImage,
      byteSize: invalidImage.byteLength,
    });
    const complete = await app.inject({
      method: 'POST',
      url: `/v1/ielts/writing/task1/chart-uploads/${assetId}/complete`,
      headers: headers(),
    });
    expect(complete.statusCode).toBe(400);
    expect(storage.published).toEqual([]);
    expect(storage.deletedStaging).toContain(intent.stagingKey);
    expect(repository.rows.get(assetId)?.status).toBe('rejected');
  });

  it('returns 413 and rejects the intent when sanitized output exceeds 10 MiB', async () => {
    const source = await compressedWebpWithOversizedSanitizedOutput();
    expect(source.byteLength).toBeLessThanOrEqual(WRITING_CHART_MAX_BYTES);
    const create = await app.inject({
      method: 'POST',
      url: '/v1/ielts/writing/task1/chart-uploads',
      headers: headers(),
      payload: { content_type: 'image/webp', byte_size: source.byteLength },
    });
    const assetId = uploadGrant(create).data.asset_id;
    const intent = repository.rows.get(assetId) as WritingChartUploadIntent;
    storage.upload(
      intent.stagingKey,
      { bytes: source, byteSize: source.byteLength },
      'image/webp',
    );

    const complete = await app.inject({
      method: 'POST',
      url: `/v1/ielts/writing/task1/chart-uploads/${assetId}/complete`,
      headers: headers(),
    });

    expect(complete.statusCode).toBe(413);
    expect(storage.published).toEqual([]);
    expect(storage.deletedStaging).toContain(intent.stagingKey);
    expect(repository.rows.get(assetId)?.status).toBe('rejected');
  }, 15_000);

  it('rejects unsupported and oversized declarations before storing an intent', async () => {
    const unsupported = await app.inject({
      method: 'POST',
      url: '/v1/ielts/writing/task1/chart-uploads',
      headers: headers(),
      payload: { content_type: 'image/svg+xml', byte_size: 36 },
    });
    const oversized = await app.inject({
      method: 'POST',
      url: '/v1/ielts/writing/task1/chart-uploads',
      headers: headers(),
      payload: { content_type: 'image/png', byte_size: 10 * 1024 * 1024 + 1 },
    });
    expect(unsupported.statusCode).toBe(400);
    expect(oversized.statusCode).toBe(413);
    expect(repository.rows.size).toBe(0);
  });

  it('publishes one asset only when completion is requested concurrently', async () => {
    const create = await app.inject({
      method: 'POST',
      url: '/v1/ielts/writing/task1/chart-uploads',
      headers: headers(),
      payload: {
        content_type: 'image/png',
        byte_size: chartBytes().byteSize,
      },
    });
    const assetId = uploadGrant(create).data.asset_id;
    const intent = repository.rows.get(assetId) as WritingChartUploadIntent;
    storage.upload(intent.stagingKey);

    const complete = () =>
      app.inject({
        method: 'POST',
        url: `/v1/ielts/writing/task1/chart-uploads/${assetId}/complete`,
        headers: headers(),
      });
    const responses = await Promise.all([complete(), complete()]);

    expect(responses.map(({ statusCode }) => statusCode)).toEqual([200, 200]);
    expect(
      responses[0] !== undefined ? chartAsset(responses[0]).data : undefined,
    ).toEqual(
      responses[1] !== undefined ? chartAsset(responses[1]).data : undefined,
    );
    expect(storage.published).toEqual([intent.publishedKey]);
  });

  it('frees the reservation when marking the asset published fails, so a retry completes it', async () => {
    const create = await app.inject({
      method: 'POST',
      url: '/v1/ielts/writing/task1/chart-uploads',
      headers: headers(),
      payload: {
        content_type: 'image/png',
        byte_size: chartBytes().byteSize,
      },
    });
    const assetId = uploadGrant(create).data.asset_id;
    const intent = repository.rows.get(assetId) as WritingChartUploadIntent;
    storage.upload(intent.stagingKey);
    const complete = () =>
      app.inject({
        method: 'POST',
        url: `/v1/ielts/writing/task1/chart-uploads/${assetId}/complete`,
        headers: headers(),
      });

    repository.failNextMark = true;
    const failed = await complete();

    expect(failed.statusCode).toBeGreaterThanOrEqual(500);
    expect(repository.rows.get(assetId)?.status).toBe('open');
    const retried = await complete();
    expect(retried.statusCode).toBe(200);
    expect(repository.rows.get(assetId)?.status).toBe('published');
  });

  it('allows concurrent storage reads while processing images one at a time', async () => {
    storage.inspectionDelayMs = 20;
    const intents = await Promise.all(
      [1, 2].map(async () => {
        const create = await app.inject({
          method: 'POST',
          url: '/v1/ielts/writing/task1/chart-uploads',
          headers: headers(),
          payload: {
            content_type: 'image/png',
            byte_size: chartBytes().byteSize,
          },
        });
        const assetId = uploadGrant(create).data.asset_id;
        const intent = repository.rows.get(assetId) as WritingChartUploadIntent;
        storage.upload(intent.stagingKey);
        return assetId;
      }),
    );

    await Promise.all(
      intents.map((assetId) =>
        app.inject({
          method: 'POST',
          url: `/v1/ielts/writing/task1/chart-uploads/${assetId}/complete`,
          headers: headers(),
        }),
      ),
    );

    expect(storage.maxConcurrentInspections).toBe(2);
    expect(storage.published).toHaveLength(2);
  });
});
