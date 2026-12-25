import { storageUnavailable } from '@/common/errors/upload-errors';
import { getMetrics } from '@/common/observability/metrics/metrics';
import { createRequestContext } from '@/common/request-context/request-context.factory';
import {
  type SpeakingAudioCeilingDecision,
  type SpeakingAudioOrganizationHolding,
} from '@/modules/speaking/audio/application/speaking-audio-org-ceiling.policy';
import { SpeakingAudioCoreRepositoryAdapter } from '@/modules/speaking/audio/application/speaking-audio-upload-session.adapters';
import { speakingAudioUploadSessionPolicy } from '@/modules/speaking/audio/application/speaking-audio-upload-session.policy';
import { SpeakingAudioCoreStorageAdapter } from '@/modules/speaking/audio/application/speaking-audio-upload-storage-adapter';
import type {
  SpeakingAudioAssetStoragePort,
  SpeakingAudioUploadRepositoryPort,
} from '@/modules/speaking/audio/application/speaking-audio-upload.port';
import { SpeakingAudioUploadService } from '@/modules/speaking/audio/application/speaking-audio-upload.service';
import {
  type SpeakingAudioAsset,
  type SpeakingAudioUploadIntent,
  speakingAudioObjectKey,
  speakingAudioStagingObjectKey,
} from '@/modules/speaking/audio/domain/speaking-audio-asset';
import { UploadSessionService } from '@/modules/uploads/public';

import { unusedDurableCleanup } from './in-memory-speaking-cleanup';
import { InMemorySpeakingPublication } from './in-memory-speaking-publication';

export const ASSET_ID = 'aud_01J00000000000000000000001';
export const NOW = new Date('2026-10-03T04:00:00.000Z');
type Stored = { contentType: string; byteSize: number; bytes: string };

export class Repository implements SpeakingAudioUploadRepositoryPort {
  intent: SpeakingAudioUploadIntent | undefined;
  asset: SpeakingAudioAsset | undefined;
  /** What the Org currently holds; a test sets it to reach a ceiling. */
  holding: SpeakingAudioOrganizationHolding = {
    openIntents: 0,
    issuedInWindow: 0,
    storedBytes: 0,
  };
  rejectedCount = 0;
  failCompletionOnce = false;
  afterAssetRecorded: (() => Promise<void>) | undefined;
  readonly publication: InMemorySpeakingPublication;
  readonly beginPublication: SpeakingAudioUploadRepositoryPort['beginPublication'];
  readonly finalizePublication: SpeakingAudioUploadRepositoryPort['finalizePublication'];
  readonly releasePublication: SpeakingAudioUploadRepositoryPort['releasePublication'];
  readonly listDurableCleanupCandidates: SpeakingAudioUploadRepositoryPort['listDurableCleanupCandidates'];
  readonly claimDurableCleanupCandidate: SpeakingAudioUploadRepositoryPort['claimDurableCleanupCandidate'];
  readonly removeDurableCleanupCandidate: SpeakingAudioUploadRepositoryPort['removeDurableCleanupCandidate'];

  constructor() {
    this.publication = new InMemorySpeakingPublication({
      now: () => NOW,
      findUpload: (owner) => this.findUpload(owner),
      commitAsset: (asset) => {
        this.asset = asset;
        this.intent = undefined;
      },
      beforeCommit: async () => {
        await this.afterAssetRecorded?.();
        if (this.failCompletionOnce) {
          this.failCompletionOnce = false;
          throw new Error('simulated crash after copy');
        }
      },
    });
    this.beginPublication = this.publication.beginPublication;
    this.finalizePublication = this.publication.finalizePublication;
    this.releasePublication = this.publication.releasePublication;
    this.listDurableCleanupCandidates =
      unusedDurableCleanup.listDurableCleanupCandidates;
    this.claimDurableCleanupCandidate =
      unusedDurableCleanup.claimDurableCleanupCandidate;
    this.removeDurableCleanupCandidate =
      unusedDurableCleanup.removeDurableCleanupCandidate;
  }

  async createIntent(intent: SpeakingAudioUploadIntent): Promise<void> {
    this.intent = intent;
  }
  async createIntentWithinCeiling(input: {
    readonly intent: SpeakingAudioUploadIntent;
    readonly decide: (
      holding: SpeakingAudioOrganizationHolding,
    ) => SpeakingAudioCeilingDecision;
  }): Promise<SpeakingAudioCeilingDecision> {
    const decision = input.decide(this.holding);
    if (decision.kind === 'refused') return decision;
    this.intent = input.intent;
    return decision;
  }
  async findUpload(owner: {
    readonly assetId: string;
    readonly organizationId: string;
    readonly endUserId: string;
    readonly environment: 'production' | 'sandbox';
  }) {
    const matches = (
      candidate:
        | { readonly organizationId: string; readonly endUserId: string }
        | undefined,
    ): boolean =>
      candidate === undefined ||
      (candidate.organizationId === owner.organizationId &&
        candidate.endUserId === owner.endUserId);
    if (this.asset !== undefined && matches(this.asset))
      return { kind: 'asset' as const, asset: this.asset };
    if (this.intent === undefined || !matches(this.intent))
      return { kind: 'missing' as const };
    return { kind: 'intent' as const, intent: this.intent };
  }
  async confirmRefreshableIntent(): Promise<boolean> {
    return true;
  }
  async removeRejectedIntent(): Promise<void> {
    this.intent = undefined;
  }
  async completeIntent(
    input: Parameters<SpeakingAudioUploadRepositoryPort['completeIntent']>[0],
  ): Promise<
    Awaited<ReturnType<SpeakingAudioUploadRepositoryPort['completeIntent']>>
  > {
    if (this.asset !== undefined) {
      return { kind: 'already_completed', asset: this.asset };
    }
    const intent = this.intent;
    if (intent?.status !== 'open' || intent.expiresAt <= input.now()) {
      return { kind: 'missing' };
    }
    const prepared = await input.prepare(intent);
    if (prepared.kind === 'released') {
      return { kind: 'released' };
    }
    if (prepared.kind === 'refused') {
      this.rejectedCount += 1;
      this.intent = { ...intent, status: 'rejected' };
      return { kind: 'refused', refusal: prepared.refusal };
    }
    if (intent.expiresAt <= input.now()) return { kind: 'missing' };
    this.asset = prepared.asset;
    this.intent = undefined;
    return { kind: 'created', asset: prepared.asset };
  }
}

export class Storage implements SpeakingAudioAssetStoragePort {
  readonly objects = new Map<string, Stored>();
  readonly described: string[] = [];
  readonly deleted: string[] = [];
  readonly events: string[] = [];
  readonly signed: string[] = [];
  readonly operationSignals: (AbortSignal | undefined)[] = [];
  corruptFinal = false;
  failCopy = false;
  failFinalDescribe = false;
  failStageDelete = false;
  copyStarted: (() => void) | undefined;
  beforeCopyComplete: (() => Promise<void>) | undefined;
  copyCount = 0;

  async readObject(): Promise<never> {
    throw new Error('not used by upload tests');
  }

  async createUploadUrl(input: { readonly objectKey: string }) {
    this.signed.push(input.objectKey);
    return {
      url: 'https://storage.test/upload',
      expiresAt: new Date(NOW.getTime() + 300_000),
    };
  }
  async describeObject(
    input: { readonly objectKey: string },
    signal?: AbortSignal,
  ) {
    this.operationSignals.push(signal);
    this.events.push('describe');
    this.described.push(input.objectKey);
    if (this.failFinalDescribe && !input.objectKey.endsWith('/upload')) {
      throw storageUnavailable(
        'SPEAKING_AUDIO_STORAGE_UNAVAILABLE',
        'Speaking audio storage is unavailable',
      );
    }
    const object = this.objects.get(input.objectKey);
    return object === undefined
      ? undefined
      : { contentType: object.contentType, byteSize: object.byteSize };
  }
  async copyObject(
    input: {
      readonly sourceObjectKey: string;
      readonly destinationObjectKey: string;
    },
    signal?: AbortSignal,
  ): Promise<void> {
    this.operationSignals.push(signal);
    this.events.push('copy');
    this.copyCount += 1;
    if (this.failCopy) {
      throw storageUnavailable(
        'SPEAKING_AUDIO_STORAGE_UNAVAILABLE',
        'Speaking audio storage is unavailable',
      );
    }
    this.copyStarted?.();
    await this.beforeCopyComplete?.();
    const source = this.objects.get(input.sourceObjectKey);
    if (source !== undefined) {
      this.objects.set(
        input.destinationObjectKey,
        this.corruptFinal
          ? { ...source, contentType: 'audio/ogg' }
          : { ...source },
      );
    }
  }
  async deleteObject(input: { readonly objectKey: string }): Promise<void> {
    this.deleted.push(input.objectKey);
    if (this.failStageDelete && input.objectKey.endsWith('/upload'))
      throw new Error('delete unavailable');
    this.objects.delete(input.objectKey);
  }
}

export function setup() {
  const repository = new Repository();
  const storage = new Storage();
  const policy = speakingAudioUploadSessionPolicy();
  const core = new UploadSessionService(
    new SpeakingAudioCoreRepositoryAdapter(repository, () => NOW),
    new SpeakingAudioCoreStorageAdapter(storage),
    policy,
    () => ASSET_ID,
    () => NOW,
  );
  const service = new SpeakingAudioUploadService(core);
  const context = createRequestContext({
    requestId: 'req_test',
    receivedAt: NOW,
    deadlineMs: 10_000,
    organizationId: 'org_test',
    environment: 'sandbox',
    userId: 'student-test',
    scopes: ['speaking:grade'],
  });
  const intent: SpeakingAudioUploadIntent = {
    assetId: ASSET_ID,
    organizationId: 'org_test',
    endUserId: 'student-test',
    environment: 'sandbox',
    objectKey: speakingAudioObjectKey('org_test', ASSET_ID),
    contentType: 'audio/wav',
    byteSize: 1_024,
    createdAt: NOW,
    expiresAt: new Date(NOW.getTime() + 3_600_000),
    status: 'open',
  };
  return { repository, storage, service, context, intent };
}

export async function openUpload(h: ReturnType<typeof setup>) {
  const grant = await h.service.requestUpload({
    context: h.context,
    contentType: 'audio/wav',
    byteSize: 1_024,
  });
  return {
    grant,
    stagingKey: speakingAudioStagingObjectKey('org_test', ASSET_ID),
  };
}

export function stored(bytes = 'accepted bytes'): Stored {
  return { contentType: 'audio/wav', byteSize: 1_024, bytes };
}

export async function completeAfterTransientFailure(
  h: ReturnType<typeof setup>,
  fail: () => void,
  recover: () => void,
  afterFailure?: () => void,
): Promise<void> {
  const { stagingKey } = await openUpload(h);
  h.storage.objects.set(stagingKey, stored());
  fail();

  await expect(
    h.service.completeUpload({ context: h.context, assetId: ASSET_ID }),
  ).rejects.toMatchObject({
    code: 'SPEAKING_AUDIO_STORAGE_UNAVAILABLE',
    retryable: true,
  });
  expect(h.repository.intent?.status).toBe('open');
  expect(h.repository.asset).toBeUndefined();
  expect(h.repository.rejectedCount).toBe(0);
  afterFailure?.();

  recover();
  const completed = await h.service.completeUpload({
    context: h.context,
    assetId: ASSET_ID,
  });
  expect(completed.created).toBe(true);
  const replay = await h.service.completeUpload({
    context: h.context,
    assetId: ASSET_ID,
  });
  expect(replay.created).toBe(false);
  expect(replay.asset).toEqual(completed.asset);
  expect(h.repository.asset).toEqual(completed.asset);
  expect(h.storage.signed).toHaveLength(1);
}

export function deferred() {
  const state: { resolve?: () => void } = {};
  const promise = new Promise<void>((resolve) => {
    state.resolve = resolve;
  });
  return {
    promise,
    resolve: () => {
      if (state.resolve === undefined) throw new Error('deferred is not ready');
      state.resolve();
    },
  };
}

export async function rejectedCount(): Promise<number> {
  const line = (await getMetrics())
    .split('\n')
    .find((sample) =>
      sample.startsWith('aihub_rejected_total{reason="rate_limit"} '),
    );
  return Number(line?.split(' ').at(-1) ?? 0);
}
