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
import { AvatarUploadResponseSchema } from '@/contracts/avatar/avatar';
import { USER_ACCOUNT_REPOSITORY } from '@/modules/auth/accounts/application/user-account.port';
import type { LocalAccountStatus } from '@/modules/auth/local-credentials/public/local-auth';
import { AUTH_RATE_LIMITER } from '@/modules/auth/rate-limit/application/auth-rate-limiter.port';
import { ALLOW_ALL_AUTH_RATE_LIMITER } from '@/modules/auth/testing/stubs/allow-all-auth-rate-limiter';
import {
  NO_USER_ACCESS_TOKEN_REVOCATIONS,
  verifiedUserAccessToken,
} from '@/modules/auth/testing/stubs/user-access-token-verifier.stub';
import { userAccountStatus } from '@/modules/auth/testing/stubs/user-account-status.stub';
import { USER_ACCESS_TOKEN_REVOCATION_RECORD } from '@/modules/auth/user-access-tokens/application/user-access-token-revocation-record.port';
import {
  USER_ACCESS_TOKEN_VERIFIER,
  type UserAccessTokenVerifierPort,
} from '@/modules/auth/web-sessions/application/access-token/user-access-token.port';
import {
  AVATAR_REPOSITORY,
  type AvatarRepositoryPort,
} from '@/modules/avatar/application/avatar-repository.port';
import {
  AVATAR_STORAGE,
  type AvatarStoragePort,
  type ListedAvatarObject,
  type StagedAvatarObject,
  type StoredAvatarObject,
} from '@/modules/avatar/application/avatar-storage.port';
import { isAvatarContentType } from '@/modules/avatar/domain/avatar';
import { InMemoryAvatarRepository } from '@/modules/avatar/testing/in-memory-avatar.repository';
import sharp from 'sharp';

export const USER_ID = 'usr_01J00000000000000000000000';
export const OTHER_USER_ID = 'usr_01J00000000000000000000009';
export const REQUEST_ID = 'req_01J00000000000000000000000';
export const UPLOADS_URL = '/v1/me/avatar/uploads';
export const UPLOAD_URL =
  'https://s3.wispace.app/aihub-user-assets/users/usr_x/avatar/ava_x/original?X-Amz-Signature=sig';
export const MiB = 1024 * 1024;
export const PUBLIC_ORIGIN = 'https://s3.wispace.app/aihub-user-assets/';

export async function imageBytes(
  contentType: 'image/jpeg' | 'image/png' | 'image/webp',
): Promise<Buffer> {
  const pipeline = sharp({
    create: {
      width: 2,
      height: 2,
      channels: 3,
      background: { r: 10, g: 20, b: 30 },
    },
  });
  if (contentType === 'image/jpeg') return pipeline.jpeg().toBuffer();
  if (contentType === 'image/webp') return pipeline.webp().toBuffer();
  return pipeline.png().toBuffer();
}

export function expectErrorCode(
  response: { json(): unknown },
  code: string,
): void {
  expect(response.json()).toMatchObject({ error: { code } });
}

export function storageUnavailable(): AppError {
  return new AppError({
    code: 'AVATAR_STORAGE_UNAVAILABLE',
    message: 'Avatar storage is unavailable',
    retryable: true,
  });
}

export class FakeAvatarStorage implements AvatarStoragePort {
  readonly objects = new Map<string, StoredAvatarObject>();
  readonly stagingObjects = new Map<string, StoredAvatarObject>();
  readonly stagingBytes = new Map<string, Uint8Array>();
  readonly finalBytes = new Map<string, Uint8Array>();
  readonly signed: Array<{
    objectKey: string;
    contentType: string;
  }> = [];
  readonly deleted: string[] = [];
  readonly stagingDeleted: string[] = [];
  unavailable = false;
  deleteFails = false;

  async createUploadUrl(input: {
    readonly objectKey: string;
    readonly contentType: string;
  }) {
    if (this.unavailable) throw storageUnavailable();
    this.signed.push({ ...input });
    return {
      url: UPLOAD_URL,
      // Far-future and fixed: a past instant would be an already-expired grant
      // that holds no open slot, and the ceiling could never be reached (#374).
      expiresAt: new Date('2099-01-01T00:00:00.000Z'),
    };
  }

  publicUrl(objectKey: string): string {
    if (this.unavailable) throw storageUnavailable();
    return `${PUBLIC_ORIGIN}${objectKey}`;
  }

  async describeStagingObject(objectKey: string, _signal?: AbortSignal) {
    if (this.unavailable) throw storageUnavailable();
    return this.stagingObjects.get(objectKey);
  }

  async readStagingObject(
    objectKey: string,
    _etag: string | undefined,
    _signal?: AbortSignal,
  ): Promise<StagedAvatarObject | undefined> {
    if (this.unavailable) throw storageUnavailable();
    const object = this.stagingObjects.get(objectKey);
    const bytes = this.stagingBytes.get(objectKey);
    return object === undefined || bytes === undefined
      ? undefined
      : { contentType: object.contentType, bytes };
  }

  async putFinalObject(input: {
    readonly objectKey: string;
    readonly contentType: 'image/jpeg' | 'image/png' | 'image/webp';
    readonly bytes: Uint8Array;
  }) {
    if (this.unavailable) throw storageUnavailable();
    this.finalBytes.set(input.objectKey, input.bytes);
    this.objects.set(input.objectKey, {
      contentType: input.contentType,
      byteSize: input.bytes.byteLength,
      lastModified: new Date(),
    });
  }

  async describeFinalObject(objectKey: string) {
    if (this.unavailable) throw storageUnavailable();
    return this.objects.get(objectKey);
  }

  async deleteStagingObject(objectKey: string) {
    if (this.deleteFails) throw storageUnavailable();
    this.stagingDeleted.push(objectKey);
    this.stagingObjects.delete(objectKey);
    this.stagingBytes.delete(objectKey);
  }

  async deleteObject(objectKey: string, _signal?: AbortSignal) {
    if (this.deleteFails) throw storageUnavailable();
    this.deleted.push(objectKey);
    this.objects.delete(objectKey);
    this.finalBytes.delete(objectKey);
  }

  async *listStagingObjects(): AsyncIterable<ListedAvatarObject> {}

  async *listObjects(): AsyncIterable<ListedAvatarObject> {
    // Not used over HTTP: only the operator sweep lists.
  }
}

export class AvatarHarness {
  app!: NestFastifyApplication;
  storage!: FakeAvatarStorage;
  repository!: InMemoryAvatarRepository;
  accountStatus: LocalAccountStatus = 'active';

  async init(): Promise<void> {
    this.storage = new FakeAvatarStorage();
    this.repository = new InMemoryAvatarRepository();
    const verifier: UserAccessTokenVerifierPort = {
      verify: async (token: string) => {
        if (token === 'valid.token.value')
          return verifiedUserAccessToken(USER_ID, 'jti_01');
        if (token === 'other.token.value')
          return verifiedUserAccessToken(OTHER_USER_ID, 'jti_02');
        throw new Error('invalid token');
      },
    };

    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(AUTH_RATE_LIMITER)
      .useValue(ALLOW_ALL_AUTH_RATE_LIMITER)
      .overrideProvider(AVATAR_STORAGE)
      .useValue(this.storage)
      .overrideProvider(AVATAR_REPOSITORY)
      .useValue(this.repository satisfies AvatarRepositoryPort)
      .overrideProvider(USER_ACCESS_TOKEN_VERIFIER)
      .useValue(verifier)
      .overrideProvider(USER_ACCOUNT_REPOSITORY)
      .useValue(userAccountStatus(() => this.accountStatus))
      .overrideProvider(USER_ACCESS_TOKEN_REVOCATION_RECORD)
      .useValue(NO_USER_ACCESS_TOKEN_REVOCATIONS)
      .compile();

    this.app = moduleRef.createNestApplication<NestFastifyApplication>(
      new FastifyAdapter({ genReqId: () => REQUEST_ID }),
    );
    const fastify = this.app.getHttpAdapter().getInstance();
    registerRequestLifecycle(fastify);
    registerSecurityHeaders(fastify);
    await this.app.init();
    await this.app.getHttpAdapter().getInstance().ready();
  }

  async close(): Promise<void> {
    await this.app.close();
  }

  reset(): void {
    this.accountStatus = 'active';
    this.storage.objects.clear();
    this.storage.stagingObjects.clear();
    this.storage.stagingBytes.clear();
    this.storage.finalBytes.clear();
    this.storage.signed.length = 0;
    this.storage.deleted.length = 0;
    this.storage.stagingDeleted.length = 0;
    this.storage.unavailable = false;
    this.storage.deleteFails = false;
    this.repository.avatars.clear();
    this.repository.audits.length = 0;
    this.repository.grants.clear();
    this.repository.beforeNextChange = undefined;
  }

  requestUpload(
    body: unknown = { content_type: 'image/png', byte_size: 1234 },
    token = 'valid.token.value',
  ) {
    return this.app.inject({
      method: 'POST',
      url: UPLOADS_URL,
      headers: { authorization: `Bearer ${token}` },
      payload: body as Record<string, unknown>,
    });
  }

  complete(assetId: string, token = 'valid.token.value') {
    return this.app.inject({
      method: 'POST',
      url: `${UPLOADS_URL}/${assetId}/complete`,
      headers: { authorization: `Bearer ${token}` },
    });
  }

  async uploadedAsset(
    overrides: Partial<StoredAvatarObject> & {
      readonly bytes?: Uint8Array;
    } = {},
  ): Promise<{ assetId: string; objectKey: string }> {
    const response = await this.requestUpload();
    const assetId = Value.Parse(
      AvatarUploadResponseSchema,
      response.json<unknown>(),
    ).data.asset_id;
    const objectKey = `users/${USER_ID}/avatar/${assetId}/original`;
    const { bytes: bytesOverride, ...stored } = overrides;
    const contentType = stored.contentType;
    const bytes =
      bytesOverride ??
      (contentType === undefined || contentType === 'image/png'
        ? await imageBytes('image/png')
        : isAvatarContentType(contentType)
          ? await imageBytes(contentType)
          : undefined);
    if (bytes !== undefined) this.storage.stagingBytes.set(objectKey, bytes);
    this.storage.stagingObjects.set(objectKey, {
      contentType: 'image/png',
      byteSize: bytes?.byteLength ?? 1234,
      lastModified: new Date(),
      ...stored,
    });
    return { assetId, objectKey };
  }
}
