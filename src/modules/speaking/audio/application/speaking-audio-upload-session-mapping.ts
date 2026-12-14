import { storageUnavailable } from '@/common/errors/upload-errors';
import {
  type SpeakingAudioAsset,
  type SpeakingAudioContentType,
  type SpeakingAudioEnvironment,
  type SpeakingAudioUploadIntent,
  isSpeakingAudioContentType,
  speakingAudioStagingObjectKey,
} from '@/modules/speaking/audio/domain/speaking-audio-asset';
import {
  type UploadSessionCleanupCandidate as CleanupBase,
  type UploadSessionIntent as IntentBase,
  type UploadSessionLookup as LookupBase,
  type UploadSessionOwner as OwnerBase,
  type PublishedUploadSession as PubBase,
} from '@/modules/uploads/public';

import type {
  SpeakingAudioCleanupCandidate,
  SpeakingAudioUploadOwner,
} from './speaking-audio-upload.port';

export type CorePublished = PubBase<
  SpeakingAudioContentType,
  SpeakingAudioEnvironment
>;
export type CoreCandidate = CleanupBase<SpeakingAudioEnvironment>;
export type CoreIntent = IntentBase<
  SpeakingAudioContentType,
  SpeakingAudioEnvironment
>;
export type CoreLookup = LookupBase<
  SpeakingAudioContentType,
  SpeakingAudioEnvironment
>;
export type CoreOwner = OwnerBase<SpeakingAudioEnvironment>;

export function speakingOwner(owner: CoreOwner): SpeakingAudioUploadOwner {
  const environment: string = owner.environment;
  if (
    owner.organizationId === undefined ||
    (environment !== 'production' && environment !== 'sandbox')
  ) {
    throw storageUnavailable(
      'SPEAKING_AUDIO_STORAGE_UNAVAILABLE',
      'Speaking audio storage is unavailable',
    );
  }
  return {
    assetId: owner.assetId,
    organizationId: owner.organizationId,
    endUserId: owner.endUserId,
    environment: owner.environment,
  };
}

export function speakingIntent(intent: CoreIntent): SpeakingAudioUploadIntent {
  const owner = speakingOwner(intent);
  return {
    ...owner,
    objectKey: intent.publishedKey,
    contentType: intent.contentType,
    byteSize: intent.byteSize,
    createdAt: intent.createdAt,
    expiresAt: intent.expiresAt,
    status: intent.status === 'rejected' ? 'rejected' : 'open',
  };
}

export function coreIntent(intent: SpeakingAudioUploadIntent): CoreIntent {
  return {
    assetId: intent.assetId,
    organizationId: intent.organizationId,
    endUserId: intent.endUserId,
    environment: intent.environment,
    stagingKey: speakingAudioStagingObjectKey(
      intent.organizationId,
      intent.assetId,
    ),
    publishedKey: intent.objectKey,
    contentType: intent.contentType,
    byteSize: intent.byteSize,
    createdAt: intent.createdAt,
    expiresAt: intent.expiresAt,
    status: intent.status === 'rejected' ? 'rejected' : 'open',
  };
}

export function coreAsset(
  asset: SpeakingAudioAsset,
  created: boolean,
): CorePublished {
  return {
    assetId: asset.assetId,
    organizationId: asset.organizationId,
    endUserId: asset.endUserId,
    environment: asset.environment,
    stagingKey: speakingAudioStagingObjectKey(
      asset.organizationId,
      asset.assetId,
    ),
    publishedKey: asset.objectKey,
    contentType: asset.contentType,
    byteSize: asset.byteSize,
    createdAt: asset.acceptedAt,
    expiresAt: asset.retentionExpiresAt,
    status: 'published',
    publishedAt: asset.acceptedAt,
    retentionExpiresAt: asset.retentionExpiresAt,
    imageUrl: '',
    created,
  };
}

export function speakingCleanupIntent(
  candidate: CoreCandidate,
): SpeakingAudioUploadIntent | undefined {
  if (
    candidate.kind !== 'intent' ||
    candidate.organizationId === undefined ||
    candidate.endUserId === undefined ||
    candidate.contentType === undefined ||
    !isSpeakingAudioContentType(candidate.contentType) ||
    candidate.byteSize === undefined ||
    candidate.expiresAt === undefined ||
    (candidate.status !== 'open' && candidate.status !== 'rejected')
  ) {
    return undefined;
  }
  return {
    assetId: candidate.assetId,
    organizationId: candidate.organizationId,
    endUserId: candidate.endUserId,
    environment: candidate.environment,
    objectKey: candidate.publishedKey,
    contentType: candidate.contentType,
    byteSize: candidate.byteSize,
    createdAt: candidate.createdAt,
    expiresAt: candidate.expiresAt,
    status: candidate.status,
  };
}

export function speakingCleanupCandidate(
  candidate: CoreCandidate,
): SpeakingAudioCleanupCandidate | undefined {
  if (
    (candidate.kind !== 'intent' && candidate.kind !== 'reservation') ||
    candidate.organizationId === undefined ||
    candidate.endUserId === undefined ||
    candidate.status === undefined ||
    candidate.expiresAt === undefined ||
    (candidate.kind === 'reservation' && candidate.reservationId === undefined)
  ) {
    return undefined;
  }
  return {
    kind: candidate.kind,
    candidateId: candidate.candidateId ?? candidate.assetId,
    assetId: candidate.assetId,
    organizationId: candidate.organizationId,
    endUserId: candidate.endUserId,
    environment: candidate.environment,
    objectKey: candidate.publishedKey,
    createdAt: candidate.createdAt,
    expiresAt: candidate.expiresAt,
    status: candidate.status,
    ...(candidate.reservationId === undefined
      ? {}
      : { reservationId: candidate.reservationId }),
    ...(candidate.lastCleanedAt === undefined
      ? {}
      : { lastCleanedAt: candidate.lastCleanedAt }),
  };
}
