import type { AihubEnvironment } from '@/common/request-context/aihub-environment';
import {
  FastifyAdapter,
  type NestFastifyApplication,
} from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import { Value } from '@sinclair/typebox/value';

import { AppModule } from '@/app.module';
import { AppError } from '@/common/errors/app-error';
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
  type SpeakingAudioAsset,
  type SpeakingAudioUploadIntent,
} from '@/modules/speaking/audio/domain/speaking-audio-asset';
import { registerTestHttpApplication } from '../http/register-test-http-application';
import { overrideOpenEndUserErasureFence } from '../privacy/end-user-erasure-fence.testing';
import { useTestRuntimeConfiguration } from '../runtime/test-runtime-configuration';
import { noopDurableCleanup } from './in-memory-speaking-cleanup';
import { InMemorySpeakingPublication } from './in-memory-speaking-publication';

export function uploadUrlBody(response: { json(): unknown }) {
  return Value.Parse(SpeakingAudioUploadUrlResponseSchema, response.json());
}

export function audioAssetBody(response: { json(): unknown }) {
  return Value.Parse(SpeakingAudioAssetResponseSchema, response.json());
}

export function expectErrorCode(
  response: { json(): unknown },
  code: string,
): void {
  expect(response.json()).toMatchObject({ error: { code } });
}

export class FakeAudioUploadRepository
  implements SpeakingAudioUploadRepositoryPort
{
  readonly intents = new Map<string, SpeakingAudioUploadIntent>();
  readonly assets = new Map<string, SpeakingAudioAsset>();
  readonly publication: InMemorySpeakingPublication;
  readonly beginPublication: SpeakingAudioUploadRepositoryPort['beginPublication'];
  readonly finalizePublication: SpeakingAudioUploadRepositoryPort['finalizePublication'];
  readonly releasePublication: SpeakingAudioUploadRepositoryPort['releasePublication'];
  readonly listDurableCleanupCandidates: SpeakingAudioUploadRepositoryPort['listDurableCleanupCandidates'];
  readonly claimDurableCleanupCandidate: SpeakingAudioUploadRepositoryPort['claimDurableCleanupCandidate'];
  readonly removeDurableCleanupCandidate: SpeakingAudioUploadRepositoryPort['removeDurableCleanupCandidate'];

  constructor(clock: () => Date = () => new Date()) {
    this.publication = new InMemorySpeakingPublication({
      now: clock,
      findUpload: (owner) => this.findUpload(owner),
      commitAsset: (asset) => {
        this.assets.set(asset.assetId, asset);
        this.intents.delete(asset.assetId);
      },
    });
    this.beginPublication = this.publication.beginPublication;
    this.finalizePublication = this.publication.finalizePublication;
    this.releasePublication = this.publication.releasePublication;
    this.listDurableCleanupCandidates =
      noopDurableCleanup.listDurableCleanupCandidates;
    this.claimDurableCleanupCandidate =
      noopDurableCleanup.claimDurableCleanupCandidate;
    this.removeDurableCleanupCandidate =
      noopDurableCleanup.removeDurableCleanupCandidate;
  }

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
}

export class FakeAudioAssetStorage implements SpeakingAudioAssetStoragePort {
  clock: () => Date = () => new Date();
  readonly signed: Array<{
    readonly environment: AihubEnvironment;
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

export class SpeakingAudioUploadHarness {
  app!: NestFastifyApplication;
  repository!: FakeAudioUploadRepository;
  storage!: FakeAudioAssetStorage;
  currentTime = new Date('2026-10-03T04:00:00.000Z');

  async init(): Promise<void> {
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

    this.repository = new FakeAudioUploadRepository(() => this.currentTime);
    this.storage = new FakeAudioAssetStorage();
    this.storage.clock = () => new Date(this.currentTime);
    const moduleRef = await overrideOpenEndUserErasureFence(
      Test.createTestingModule({ imports: [AppModule] }),
    )
      .overrideProvider(API_KEY_AUTHENTICATOR)
      .useValue(apiKeys)
      .overrideProvider(USER_IDENTITY_RESOLVER)
      .useValue(identities)
      .overrideProvider(RATE_LIMITER)
      .useValue({ consume: async () => ({ allowed: true }) })
      .overrideProvider(SPEAKING_AUDIO_UPLOAD_REPOSITORY)
      .useValue(this.repository)
      .overrideProvider(SPEAKING_AUDIO_ASSET_STORAGE)
      .useValue(this.storage)
      .overrideProvider(SPEAKING_AUDIO_UPLOAD_CLOCK)
      .useValue(() => new Date(this.currentTime))
      .compile();

    this.app = moduleRef.createNestApplication<NestFastifyApplication>(
      new FastifyAdapter({
        genReqId: () => 'req_01J00000000000000000000000',
      }),
    );
    registerTestHttpApplication(this.app);
    await this.app.init();
    await this.app.getHttpAdapter().getInstance().ready();
  }

  async close(): Promise<void> {
    await this.app.close();
    useTestRuntimeConfiguration({});
  }

  reset(): void {
    this.currentTime = new Date('2026-10-03T04:00:00.000Z');
    this.storage.clock = () => new Date(this.currentTime);
    this.repository.intents.clear();
    this.repository.assets.clear();
    this.repository.publication.clear();
    this.storage.signed.length = 0;
    this.storage.objects.clear();
    this.storage.deleted.length = 0;
    this.storage.described.length = 0;
    this.storage.deleteFails = false;
    this.storage.unavailable = false;
  }
}
