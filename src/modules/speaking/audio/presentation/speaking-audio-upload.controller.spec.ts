import {
  FastifyAdapter,
  type NestFastifyApplication,
} from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import { Value } from '@sinclair/typebox/value';

import { AppModule } from '@/app.module';
import { AppError } from '@/common/errors/app-error';
import { registerRequestLifecycle } from '@/common/http/hooks/request-lifecycle.hook';
import { registerSecurityHeaders } from '@/common/http/hooks/security-headers.hook';
import {
  SpeakingAudioAssetResponseSchema,
  SpeakingAudioUploadUrlResponseSchema,
} from '@/contracts/speaking/audio-upload';
import { RATE_LIMITER } from '@/modules/gateway/admission/application/rate-limiter.port';
import {
  API_KEY_AUTHENTICATOR,
  type ApiKeyAuthenticatorPort,
} from '@/modules/identity/api-keys/application/authentication/api-key-authenticator.port';
import {
  USER_IDENTITY_RESOLVER,
  type UserIdentityResolverPort,
} from '@/modules/identity/user-assertions/application/user-identity-resolver.port';
import type {
  SpeakingAudioCeilingDecision,
  SpeakingAudioOrganizationHolding,
} from '@/modules/speaking/audio/application/speaking-audio-org-ceiling.policy';
import {
  SPEAKING_AUDIO_ASSET_STORAGE,
  SPEAKING_AUDIO_UPLOAD_CLOCK,
  SPEAKING_AUDIO_UPLOAD_REPOSITORY,
  type SpeakingAudioAssetStoragePort,
  type SpeakingAudioUploadRepositoryPort,
} from '@/modules/speaking/audio/application/speaking-audio-upload.port';
import {
  SPEAKING_AUDIO_MAX_BYTES,
  type SpeakingAudioAsset,
  type SpeakingAudioUploadIntent,
  speakingAudioStagingObjectKey,
} from '@/modules/speaking/audio/domain/speaking-audio-asset';
import { useTestRuntimeConfiguration } from '../../../../../test/support/runtime/test-runtime-configuration';

function uploadUrlBody(response: { json(): unknown }) {
  return Value.Parse(SpeakingAudioUploadUrlResponseSchema, response.json());
}

function audioAssetBody(response: { json(): unknown }) {
  return Value.Parse(SpeakingAudioAssetResponseSchema, response.json());
}

function expectErrorCode(response: { json(): unknown }, code: string): void {
  expect(response.json()).toMatchObject({ error: { code } });
}

class FakeAudioUploadRepository implements SpeakingAudioUploadRepositoryPort {
  readonly intents = new Map<string, SpeakingAudioUploadIntent>();
  readonly assets = new Map<string, SpeakingAudioAsset>();

  async createIntent(intent: SpeakingAudioUploadIntent): Promise<void> {
    this.intents.set(intent.assetId, intent);
  }

  async createIntentWithinCeiling(input: {
    readonly intent: SpeakingAudioUploadIntent;
    readonly decide: (
      holding: SpeakingAudioOrganizationHolding,
    ) => SpeakingAudioCeilingDecision;
  }): Promise<SpeakingAudioCeilingDecision> {
    const decision = input.decide({
      openIntents: 0,
      issuedInWindow: 0,
      storedBytes: 0,
    });
    if (decision.kind === 'refused') return decision;
    this.intents.set(input.intent.assetId, input.intent);
    return decision;
  }

  async findUpload(input: {
    readonly assetId: string;
    readonly organizationId: string;
    readonly endUserId: string;
    readonly environment: 'production' | 'sandbox';
  }) {
    const intent = this.intents.get(input.assetId);
    if (
      intent !== undefined &&
      intent.organizationId === input.organizationId &&
      intent.endUserId === input.endUserId &&
      intent.environment === input.environment
    ) {
      return { kind: 'intent' as const, intent };
    }
    const asset = this.assets.get(input.assetId);
    if (
      asset !== undefined &&
      asset.organizationId === input.organizationId &&
      asset.endUserId === input.endUserId &&
      asset.environment === input.environment
    ) {
      return { kind: 'asset' as const, asset };
    }
    return { kind: 'missing' as const };
  }

  async confirmRefreshableIntent(input: {
    readonly owner: {
      readonly assetId: string;
      readonly organizationId: string;
      readonly endUserId: string;
      readonly environment: 'production' | 'sandbox';
    };
    readonly now: Date;
  }): Promise<boolean> {
    const found = await this.findUpload(input.owner);
    return (
      found.kind === 'intent' &&
      found.intent.status === 'open' &&
      found.intent.expiresAt > input.now
    );
  }

  async removeRejectedIntent(owner: {
    readonly assetId: string;
    readonly organizationId: string;
    readonly endUserId: string;
    readonly environment: 'production' | 'sandbox';
  }): Promise<void> {
    const found = await this.findUpload(owner);
    if (found.kind === 'intent' && found.intent.status === 'rejected') {
      this.intents.delete(owner.assetId);
    }
  }

  async completeIntent(input: {
    readonly owner: {
      readonly assetId: string;
      readonly organizationId: string;
      readonly endUserId: string;
      readonly environment: 'production' | 'sandbox';
    };
    readonly now: () => Date;
    readonly prepare: Parameters<
      SpeakingAudioUploadRepositoryPort['completeIntent']
    >[0]['prepare'];
  }): Promise<
    | { readonly kind: 'created'; readonly asset: SpeakingAudioAsset }
    | {
        readonly kind: 'already_completed';
        readonly asset: SpeakingAudioAsset;
      }
    | { readonly kind: 'missing' }
    | { readonly kind: 'refused'; readonly refusal: AppError }
    | { readonly kind: 'released' }
  > {
    const found = await this.findUpload(input.owner);
    if (found.kind === 'asset') {
      return { kind: 'already_completed', asset: found.asset };
    }
    if (
      found.kind !== 'intent' ||
      found.intent.status !== 'open' ||
      found.intent.expiresAt <= input.now()
    ) {
      return { kind: 'missing' };
    }
    const prepared = await input.prepare(found.intent);
    if (prepared.kind === 'released') {
      return { kind: 'released' };
    }
    if (prepared.kind === 'refused') {
      this.intents.set(input.owner.assetId, {
        ...found.intent,
        status: 'rejected',
      });
      return prepared;
    }
    if (found.intent.expiresAt <= input.now()) return { kind: 'missing' };
    this.assets.set(prepared.asset.assetId, prepared.asset);
    this.intents.delete(prepared.asset.assetId);
    return { kind: 'created', asset: prepared.asset };
  }

  async listCleanupCandidates(input: {
    readonly expiredBefore: Date;
    readonly limit: number;
    readonly after?: { readonly createdAt: Date; readonly assetId: string };
  }): Promise<readonly SpeakingAudioUploadIntent[]> {
    return [...this.intents.values()]
      .filter(
        (intent) =>
          intent.status === 'rejected' ||
          intent.expiresAt <= input.expiredBefore,
      )
      .filter(
        (intent) =>
          input.after === undefined ||
          intent.createdAt > input.after.createdAt ||
          (intent.createdAt.getTime() === input.after.createdAt.getTime() &&
            intent.assetId > input.after.assetId),
      )
      .sort(
        (left, right) =>
          left.createdAt.getTime() - right.createdAt.getTime() ||
          left.assetId.localeCompare(right.assetId),
      )
      .slice(0, input.limit);
  }

  async removeCleanupCandidate(input: {
    readonly intent: SpeakingAudioUploadIntent;
    readonly expiredBefore: Date;
  }): Promise<boolean> {
    const found = await this.findUpload(input.intent);
    if (
      found.kind !== 'intent' ||
      (found.intent.status !== 'rejected' &&
        found.intent.expiresAt > input.expiredBefore)
    ) {
      return false;
    }
    this.intents.delete(input.intent.assetId);
    return true;
  }
}

class FakeAudioAssetStorage implements SpeakingAudioAssetStoragePort {
  clock: () => Date = () => new Date();
  readonly signed: Array<{
    readonly environment: string;
    readonly objectKey: string;
    readonly contentType: string;
    readonly byteSize: number;
  }> = [];
  readonly objects = new Map<
    string,
    { contentType: string; byteSize: number }
  >();
  readonly deleted: string[] = [];
  readonly described: string[] = [];
  deleteFails = false;
  unavailable = false;

  async readObject(): Promise<never> {
    throw new Error('not used by upload controller tests');
  }

  async createUploadUrl(input: {
    readonly environment: 'production' | 'sandbox';
    readonly objectKey: string;
    readonly contentType: string;
    readonly byteSize: number;
  }) {
    this.signed.push({ ...input });
    return {
      url: `https://s3.wispace.app/${input.environment}/${input.objectKey}?sig=opaque`,
      expiresAt: new Date(this.clock().getTime() + 5 * 60 * 1000),
    };
  }

  async copyObject(input: {
    readonly environment: 'production' | 'sandbox';
    readonly sourceObjectKey: string;
    readonly destinationObjectKey: string;
  }): Promise<void> {
    const object = this.objects.get(input.sourceObjectKey);
    if (object !== undefined)
      this.objects.set(input.destinationObjectKey, object);
  }

  async describeObject(
    input: {
      readonly environment: 'production' | 'sandbox';
      readonly objectKey: string;
    },
    _signal?: AbortSignal,
  ) {
    this.described.push(input.objectKey);
    if (this.unavailable) {
      throw new AppError({
        code: 'SPEAKING_AUDIO_STORAGE_UNAVAILABLE',
        message: 'Speaking audio storage is unavailable',
        retryable: true,
      });
    }
    return this.objects.get(input.objectKey);
  }

  async deleteObject(input: {
    readonly environment: 'production' | 'sandbox';
    readonly objectKey: string;
  }): Promise<void> {
    if (this.deleteFails) throw new Error('storage unavailable');
    this.deleted.push(input.objectKey);
    this.objects.delete(input.objectKey);
  }
}

describe('Speaking Audio upload HTTP flow', () => {
  let app: NestFastifyApplication;
  let repository: FakeAudioUploadRepository;
  let storage: FakeAudioAssetStorage;
  let currentTime = new Date('2026-10-03T04:00:00.000Z');

  beforeAll(async () => {
    useTestRuntimeConfiguration({
      AIHUB_SANDBOX_HOST: 'sandbox.test',
      AIHUB_RUNTIME_DATABASE_SCOPE: 'sandbox',
    });
    const apiKeys: ApiKeyAuthenticatorPort = {
      authenticate: async ({ environment, value }) => {
        if (value === 'aihub_sk_revoked') {
          throw new AppError({
            code: 'UNAUTHORIZED',
            message: 'Authentication is required',
            retryable: false,
          });
        }
        if (value === 'aihub_sk_suspended_org') {
          throw new AppError({
            code: 'FORBIDDEN',
            message: 'Organization is not active',
            retryable: false,
          });
        }
        return {
          organizationId:
            value === 'aihub_sk_other'
              ? 'org_other_audio'
              : value === 'aihub_sk_no_entitlement'
                ? 'org_audio_no_speaking_entitlement'
                : 'org_audio_upload',
          apiKeyId: 'ak_audio_upload',
          environment:
            value === 'aihub_sk_generated_identity'
              ? 'production'
              : environment,
          scopes:
            value === 'aihub_sk_writing_only'
              ? ['writing.grade']
              : value === 'aihub_sk_no_scope' ||
                  value === 'aihub_sk_no_entitlement'
                ? []
                : ['speaking.grade'],
          rateLimitRpm: 600,
          maxConcurrent: 20,
          monthlyRequestQuota: null,
          hardStopOnQuota: false,
          allowedEnvironments: ['production'],
        };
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

    repository = new FakeAudioUploadRepository();
    storage = new FakeAudioAssetStorage();
    storage.clock = () => new Date(currentTime);
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(API_KEY_AUTHENTICATOR)
      .useValue(apiKeys)
      .overrideProvider(USER_IDENTITY_RESOLVER)
      .useValue(identities)
      .overrideProvider(RATE_LIMITER)
      .useValue({ consume: async () => ({ allowed: true }) })
      .overrideProvider(SPEAKING_AUDIO_UPLOAD_REPOSITORY)
      .useValue(repository)
      .overrideProvider(SPEAKING_AUDIO_ASSET_STORAGE)
      .useValue(storage)
      .overrideProvider(SPEAKING_AUDIO_UPLOAD_CLOCK)
      .useValue(() => new Date(currentTime))
      .compile();

    app = moduleRef.createNestApplication<NestFastifyApplication>(
      new FastifyAdapter({
        genReqId: () => 'req_01J00000000000000000000000',
      }),
    );
    const fastify = app.getHttpAdapter().getInstance();
    registerRequestLifecycle(fastify);
    registerSecurityHeaders(fastify);
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
  });

  afterAll(async () => {
    await app.close();
    useTestRuntimeConfiguration({});
  });

  beforeEach(() => {
    currentTime = new Date('2026-10-03T04:00:00.000Z');
    storage.clock = () => new Date(currentTime);
    repository.intents.clear();
    repository.assets.clear();
    storage.signed.length = 0;
    storage.objects.clear();
    storage.deleted.length = 0;
    storage.described.length = 0;
    storage.deleteFails = false;
    storage.unavailable = false;
  });

  it.each([
    ['no grading scope', 'aihub_sk_no_scope', 403, 'FORBIDDEN'],
    ['Writing-only scope', 'aihub_sk_writing_only', 403, 'FORBIDDEN'],
    [
      'empty effective scopes after Speaking entitlement removal',
      'aihub_sk_no_entitlement',
      403,
      'FORBIDDEN',
    ],
    ['revoked API key', 'aihub_sk_revoked', 401, 'UNAUTHORIZED'],
    ['suspended Organization', 'aihub_sk_suspended_org', 403, 'FORBIDDEN'],
  ])(
    'denies %s before any upload side effect on all routes',
    async (_, apiKey, expectedStatus, expectedCode) => {
      const create = await app.inject({
        method: 'POST',
        url: '/v1/speaking/audio/uploads',
        headers: {
          host: 'sandbox.test',
          'x-api-key': 'aihub_sk_audio_upload_test',
          'x-user-identity': 'student-123',
        },
        payload: { content_type: 'audio/wav', byte_size: 1_024 },
      });
      const assetId = uploadUrlBody(create).data.asset_id;
      const intent = repository.intents.get(assetId);
      if (intent === undefined)
        throw new Error('upload intent was not persisted');
      storage.objects.set(
        speakingAudioStagingObjectKey(intent.organizationId, intent.assetId),
        {
          contentType: 'audio/wav',
          byteSize: 1_024,
        },
      );

      for (const endpoint of [
        {
          path: '/v1/speaking/audio/uploads',
          payload: { content_type: 'audio/wav', byte_size: 1_024 },
        },
        { path: `/v1/speaking/audio/uploads/${assetId}/refresh` },
        { path: `/v1/speaking/audio/uploads/${assetId}/complete` },
      ]) {
        const before = {
          intents: repository.intents.size,
          assets: repository.assets.size,
          signed: storage.signed.length,
          described: storage.described.length,
        };
        const response = await app.inject({
          method: 'POST',
          url: endpoint.path,
          headers: {
            host: 'sandbox.test',
            'x-api-key': apiKey,
            'x-user-identity': 'student-123',
          },
          ...(endpoint.payload === undefined
            ? {}
            : { payload: endpoint.payload }),
        });

        expect(response.statusCode).toBe(expectedStatus);
        expectErrorCode(response, expectedCode);
        expect(repository.intents.size).toBe(before.intents);
        expect(repository.assets.size).toBe(before.assets);
        expect(storage.signed).toHaveLength(before.signed);
        expect(storage.described).toHaveLength(before.described);
      }
    },
  );

  it.each(['audio/mp3', 'audio/x-wav', 'audio/x-m4a', 'application/ogg'])(
    'rejects unsupported MIME value %s before creating an upload intent',
    async (contentType) => {
      const response = await app.inject({
        method: 'POST',
        url: '/v1/speaking/audio/uploads',
        headers: {
          host: 'sandbox.test',
          'x-api-key': 'aihub_sk_audio_upload_test',
          'x-user-identity': 'student-123',
        },
        payload: { content_type: contentType, byte_size: 100 },
      });

      expect(response.statusCode).toBe(400);
      expectErrorCode(response, 'INVALID_REQUEST');
    },
  );

  it('accepts the 100-byte minimum and rejects a declaration over 25 MiB', async () => {
    const headers = {
      host: 'sandbox.test',
      'x-api-key': 'aihub_sk_audio_upload_test',
      'x-user-identity': 'student-123',
    };
    const minimum = await app.inject({
      method: 'POST',
      url: '/v1/speaking/audio/uploads',
      headers,
      payload: { content_type: 'audio/ogg', byte_size: 100 },
    });
    const oversized = await app.inject({
      method: 'POST',
      url: '/v1/speaking/audio/uploads',
      headers,
      payload: {
        content_type: 'audio/ogg',
        byte_size: SPEAKING_AUDIO_MAX_BYTES + 1,
      },
    });

    expect(minimum.statusCode).toBe(201);
    expect(oversized.statusCode).toBe(413);
    expect(repository.intents.size).toBe(1);
  });

  it('creates an owner-bound intent and a signed URL for the server key', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/v1/speaking/audio/uploads',
      headers: {
        host: 'sandbox.test',
        'x-api-key': 'aihub_sk_audio_upload_test',
        'x-user-identity': 'student-123',
      },
      payload: { content_type: 'audio/wav', byte_size: 1_024 },
    });

    expect(response.statusCode).toBe(201);
    expect(response.headers['cache-control']).toBe('no-store');
    const body = uploadUrlBody(response);
    expect(body.data.upload_url).toMatch(/^https:\/\/s3\.wispace\.app\//);
    expect(body.data.asset_id).toMatch(/^aud_[0-9A-HJKMNP-TV-Z]{26}$/);
    expect(body.data).toMatchObject({
      upload_url: body.data.upload_url,
      method: 'PUT',
      headers: {
        'Content-Type': 'audio/wav',
        'Content-Length': '1024',
      },
    });
    const assetId = body.data.asset_id;
    const intent = repository.intents.get(assetId);
    expect(intent).toBeDefined();
    if (intent === undefined)
      throw new Error('upload intent was not persisted');
    expect(intent).toMatchObject({
      assetId,
      organizationId: 'org_audio_upload',
      endUserId: 'student-123',
      environment: 'sandbox',
      objectKey: `orgs/org_audio_upload/speaking/${assetId}/original`,
      contentType: 'audio/wav',
      byteSize: 1_024,
      status: 'open',
    });
    expect(intent.expiresAt.getTime() - intent.createdAt.getTime()).toBe(
      60 * 60 * 1000,
    );
    expect(storage.signed).toEqual([
      {
        environment: 'sandbox',
        objectKey: speakingAudioStagingObjectKey(
          intent.organizationId,
          intent.assetId,
        ),
        contentType: 'audio/wav',
        byteSize: 1_024,
      },
    ]);
    expect(repository.assets.size).toBe(0);
    expect(response.body).not.toContain('student-123');
  });

  it('requires the generated ID to refresh and complete a Production upload', async () => {
    const headers = {
      host: 'sandbox.test',
      'x-api-key': 'aihub_sk_generated_identity',
    };
    const start = await app.inject({
      method: 'POST',
      url: '/v1/speaking/audio/uploads',
      headers,
      payload: { content_type: 'audio/wav', byte_size: 1_024 },
    });
    expect(start.statusCode).toBe(201);
    const identity = start.headers['x-user-identity'];
    expect(typeof identity).toBe('string');
    if (typeof identity !== 'string') throw new Error('Missing generated ID');
    const assetId = uploadUrlBody(start).data.asset_id;
    storage.objects.set(
      speakingAudioStagingObjectKey('org_audio_upload', assetId),
      {
        contentType: 'audio/wav',
        byteSize: 1_024,
      },
    );

    for (const [action, status] of [
      ['refresh', 200],
      ['complete', 201],
    ] as const) {
      const url = `/v1/speaking/audio/uploads/${assetId}/${action}`;
      const missing = await app.inject({ method: 'POST', url, headers });
      expect(missing.statusCode).toBe(401);
      expectErrorCode(missing, 'USER_IDENTITY_REQUIRED');
      const otherUser = await app.inject({
        method: 'POST',
        url,
        headers: { ...headers, 'x-user-identity': 'another-user' },
      });
      expect(otherUser.statusCode).toBe(404);
      const owner = await app.inject({
        method: 'POST',
        url,
        headers: { ...headers, 'x-user-identity': identity },
      });
      expect(owner.statusCode).toBe(status);
      expect(owner.headers['x-user-identity']).toBeUndefined();
    }

    expect(repository.assets.get(assetId)).toMatchObject({
      endUserId: identity,
      environment: 'production',
    });
  });

  it('refreshes only for the same owner and leaves the intent deadline unchanged', async () => {
    const headers = {
      host: 'sandbox.test',
      'x-api-key': 'aihub_sk_audio_upload_test',
      'x-user-identity': 'student-123',
    };
    const created = await app.inject({
      method: 'POST',
      url: '/v1/speaking/audio/uploads',
      headers,
      payload: { content_type: 'audio/webm', byte_size: 2_048 },
    });
    const assetId = uploadUrlBody(created).data.asset_id;
    const before = repository.intents.get(assetId);
    if (before === undefined)
      throw new Error('upload intent was not persisted');

    const refreshed = await app.inject({
      method: 'POST',
      url: `/v1/speaking/audio/uploads/${assetId}/refresh`,
      headers,
    });

    expect(refreshed.statusCode).toBe(200);
    expect(uploadUrlBody(refreshed).data).toMatchObject({
      asset_id: assetId,
      method: 'PUT',
      headers: {
        'Content-Type': 'audio/webm',
        'Content-Length': '2048',
      },
      intent_expires_at: before.expiresAt.toISOString(),
    });
    expect(storage.signed).toHaveLength(2);
    expect(storage.signed[0]).toEqual(storage.signed[1]);
    expect(repository.intents.get(assetId)?.expiresAt).toEqual(
      before.expiresAt,
    );

    const wrongOwner = await app.inject({
      method: 'POST',
      url: `/v1/speaking/audio/uploads/${assetId}/refresh`,
      headers: { ...headers, 'x-user-identity': 'different-student' },
    });

    expect(wrongOwner.statusCode).toBe(404);
    expect(storage.signed).toHaveLength(2);
  });

  it('refuses refresh and completion after the intent expiry', async () => {
    const headers = {
      host: 'sandbox.test',
      'x-api-key': 'aihub_sk_audio_upload_test',
      'x-user-identity': 'student-123',
    };
    const created = await app.inject({
      method: 'POST',
      url: '/v1/speaking/audio/uploads',
      headers,
      payload: { content_type: 'audio/wav', byte_size: 512 },
    });
    const assetId = uploadUrlBody(created).data.asset_id;
    currentTime = new Date(currentTime.getTime() + 60 * 60 * 1000);

    const refresh = await app.inject({
      method: 'POST',
      url: `/v1/speaking/audio/uploads/${assetId}/refresh`,
      headers,
    });
    const complete = await app.inject({
      method: 'POST',
      url: `/v1/speaking/audio/uploads/${assetId}/complete`,
      headers,
    });

    expect(refresh.statusCode).toBe(404);
    expect(complete.statusCode).toBe(404);
    expect(storage.signed).toHaveLength(1);
    expect(storage.described).toEqual([]);
    expect(repository.intents.get(assetId)?.status).toBe('open');
    expect(repository.assets.has(assetId)).toBe(false);
  });

  it('keeps the intent open when the request deadline interrupts storage verification', async () => {
    const headers = {
      host: 'sandbox.test',
      'x-api-key': 'aihub_sk_audio_upload_test',
      'x-user-identity': 'student-123',
    };
    const created = await app.inject({
      method: 'POST',
      url: '/v1/speaking/audio/uploads',
      headers,
      payload: { content_type: 'audio/wav', byte_size: 1_024 },
    });
    const assetId = uploadUrlBody(created).data.asset_id;
    const timeout = jest
      .spyOn(AbortSignal, 'timeout')
      .mockReturnValue(
        AbortSignal.abort(new DOMException('expired', 'TimeoutError')),
      );
    const describe = jest
      .spyOn(storage, 'describeObject')
      .mockImplementation(async (_input, signal) => {
        if (signal?.aborted)
          throw new AppError({
            code: 'SPEAKING_AUDIO_STORAGE_UNAVAILABLE',
            message: 'Storage unavailable',
            retryable: true,
          });
        throw new Error('caller deadline did not reach storage');
      });
    try {
      const response = await app.inject({
        method: 'POST',
        url: `/v1/speaking/audio/uploads/${assetId}/complete`,
        headers,
      });
      expect(response.statusCode).toBe(503);
      expect(repository.intents.get(assetId)?.status).toBe('open');
      expect(repository.assets.size).toBe(0);
    } finally {
      timeout.mockRestore();
      describe.mockRestore();
    }
  });

  it('records only a verified object and makes successful completion idempotent', async () => {
    const headers = {
      host: 'sandbox.test',
      'x-api-key': 'aihub_sk_audio_upload_test',
      'x-user-identity': 'student-123',
    };
    const created = await app.inject({
      method: 'POST',
      url: '/v1/speaking/audio/uploads',
      headers,
      payload: { content_type: 'audio/wav', byte_size: 1_024 },
    });
    const assetId = uploadUrlBody(created).data.asset_id;
    const intent = repository.intents.get(assetId);
    if (intent === undefined)
      throw new Error('upload intent was not persisted');
    storage.objects.set(
      speakingAudioStagingObjectKey(intent.organizationId, intent.assetId),
      {
        contentType: 'audio/wav',
        byteSize: 1_024,
      },
    );

    const first = await app.inject({
      method: 'POST',
      url: `/v1/speaking/audio/uploads/${assetId}/complete`,
      headers,
    });

    expect(first.statusCode).toBe(201);
    expect(first.headers['cache-control']).toBe('no-store');
    const firstBody = audioAssetBody(first);
    const accepted = repository.assets.get(assetId);
    if (accepted === undefined) throw new Error('Audio asset was not recorded');
    expect(accepted).toMatchObject({
      assetId,
      organizationId: 'org_audio_upload',
      endUserId: 'student-123',
      environment: 'sandbox',
      objectKey: intent.objectKey,
      contentType: 'audio/wav',
      byteSize: 1_024,
    });
    expect(
      accepted.retentionExpiresAt.getTime() - accepted.acceptedAt.getTime(),
    ).toBe(30 * 24 * 60 * 60 * 1000);
    expect(repository.intents.has(assetId)).toBe(false);

    const repeat = await app.inject({
      method: 'POST',
      url: `/v1/speaking/audio/uploads/${assetId}/complete`,
      headers,
    });

    expect(repeat.statusCode).toBe(200);
    expect(audioAssetBody(repeat).data).toEqual(firstBody.data);
    expect(storage.described).toEqual([
      speakingAudioStagingObjectKey(intent.organizationId, intent.assetId),
      intent.objectKey,
    ]);
    expect(repository.assets.size).toBe(1);
  });

  it('keeps a missing object retryable, but refuses another Organization or End-User', async () => {
    const headers = {
      host: 'sandbox.test',
      'x-api-key': 'aihub_sk_audio_upload_test',
      'x-user-identity': 'student-123',
    };
    const created = await app.inject({
      method: 'POST',
      url: '/v1/speaking/audio/uploads',
      headers,
      payload: { content_type: 'audio/ogg', byte_size: 1_200 },
    });
    const assetId = uploadUrlBody(created).data.asset_id;
    const intent = repository.intents.get(assetId);
    if (intent === undefined)
      throw new Error('upload intent was not persisted');

    const otherEndUser = await app.inject({
      method: 'POST',
      url: `/v1/speaking/audio/uploads/${assetId}/complete`,
      headers: { ...headers, 'x-user-identity': 'other-student' },
    });
    const otherOrganization = await app.inject({
      method: 'POST',
      url: `/v1/speaking/audio/uploads/${assetId}/complete`,
      headers: { ...headers, 'x-api-key': 'aihub_sk_other' },
    });
    expect(otherEndUser.statusCode).toBe(404);
    expect(otherOrganization.statusCode).toBe(404);
    expect(storage.described).toEqual([]);

    const missing = await app.inject({
      method: 'POST',
      url: `/v1/speaking/audio/uploads/${assetId}/complete`,
      headers,
    });
    expect(missing.statusCode).toBe(404);
    expect(repository.intents.get(assetId)?.status).toBe('open');

    storage.objects.set(
      speakingAudioStagingObjectKey(intent.organizationId, intent.assetId),
      {
        contentType: 'audio/ogg',
        byteSize: 1_200,
      },
    );
    const retried = await app.inject({
      method: 'POST',
      url: `/v1/speaking/audio/uploads/${assetId}/complete`,
      headers,
    });
    expect(retried.statusCode).toBe(201);
    expect(repository.assets.has(assetId)).toBe(true);
  });

  it.each([
    ['wrong stored type', { contentType: 'audio/mpeg', byteSize: 1_024 }, 400],
    ['undersized object', { contentType: 'audio/wav', byteSize: 99 }, 400],
    [
      'oversized object',
      { contentType: 'audio/wav', byteSize: SPEAKING_AUDIO_MAX_BYTES + 1 },
      413,
    ],
    ['unexpected size', { contentType: 'audio/wav', byteSize: 1_023 }, 400],
  ])(
    'rejects and deletes an object with %s',
    async (_, stored, expectedStatus) => {
      const headers = {
        host: 'sandbox.test',
        'x-api-key': 'aihub_sk_audio_upload_test',
        'x-user-identity': 'student-123',
      };
      const created = await app.inject({
        method: 'POST',
        url: '/v1/speaking/audio/uploads',
        headers,
        payload: { content_type: 'audio/wav', byte_size: 1_024 },
      });
      const assetId = uploadUrlBody(created).data.asset_id;
      const intent = repository.intents.get(assetId);
      if (intent === undefined)
        throw new Error('upload intent was not persisted');
      storage.objects.set(
        speakingAudioStagingObjectKey(intent.organizationId, intent.assetId),
        stored,
      );

      const response = await app.inject({
        method: 'POST',
        url: `/v1/speaking/audio/uploads/${assetId}/complete`,
        headers,
      });

      expect(response.statusCode).toBe(expectedStatus);
      expect(storage.deleted).toEqual([
        intent.objectKey,
        speakingAudioStagingObjectKey(intent.organizationId, intent.assetId),
      ]);
      expect(repository.intents.has(assetId)).toBe(false);
      expect(repository.assets.has(assetId)).toBe(false);
    },
  );

  it('retains a rejected intent when best-effort object deletion fails', async () => {
    const headers = {
      host: 'sandbox.test',
      'x-api-key': 'aihub_sk_audio_upload_test',
      'x-user-identity': 'student-123',
    };
    const created = await app.inject({
      method: 'POST',
      url: '/v1/speaking/audio/uploads',
      headers,
      payload: { content_type: 'audio/wav', byte_size: 1_024 },
    });
    const assetId = uploadUrlBody(created).data.asset_id;
    const intent = repository.intents.get(assetId);
    if (intent === undefined)
      throw new Error('upload intent was not persisted');
    storage.objects.set(
      speakingAudioStagingObjectKey(intent.organizationId, intent.assetId),
      {
        contentType: 'audio/ogg',
        byteSize: 1_024,
      },
    );
    storage.deleteFails = true;

    const rejected = await app.inject({
      method: 'POST',
      url: `/v1/speaking/audio/uploads/${assetId}/complete`,
      headers,
    });
    const repeated = await app.inject({
      method: 'POST',
      url: `/v1/speaking/audio/uploads/${assetId}/complete`,
      headers,
    });

    expect(rejected.statusCode).toBe(400);
    expect(repeated.statusCode).toBe(404);
    expect(repository.intents.get(assetId)?.status).toBe('rejected');
    expect(repository.assets.has(assetId)).toBe(false);
  });

  it('leaves a valid intent open when object storage is unavailable', async () => {
    const headers = {
      host: 'sandbox.test',
      'x-api-key': 'aihub_sk_audio_upload_test',
      'x-user-identity': 'student-123',
    };
    const created = await app.inject({
      method: 'POST',
      url: '/v1/speaking/audio/uploads',
      headers,
      payload: { content_type: 'audio/wav', byte_size: 1_024 },
    });
    const assetId = uploadUrlBody(created).data.asset_id;
    const intent = repository.intents.get(assetId);
    if (intent === undefined)
      throw new Error('upload intent was not persisted');
    storage.unavailable = true;

    const response = await app.inject({
      method: 'POST',
      url: `/v1/speaking/audio/uploads/${assetId}/complete`,
      headers,
    });

    expect(response.statusCode).toBe(503);
    expect(repository.intents.get(assetId)?.status).toBe('open');
    expect(repository.assets.has(assetId)).toBe(false);
  });
});
