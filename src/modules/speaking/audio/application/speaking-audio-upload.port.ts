import type { AppError } from '@/common/errors/app-error';
import type { RequestContext } from '@/common/request-context/request-context';
import type { SpeakingAudio } from '@/contracts/speaking/grading';
import type { ErasureSubject } from '@/modules/privacy/public/erasure-subject';
import type {
  SpeakingAudioAsset,
  SpeakingAudioContentType,
  SpeakingAudioEnvironment,
  SpeakingAudioUploadIntent,
} from '@/modules/speaking/audio/domain/speaking-audio-asset';
import type {
  SpeakingAudioCeilingDecision,
  SpeakingAudioOrganizationHolding,
} from './speaking-audio-org-ceiling.policy';

export type SpeakingAudioUploadLookup =
  | { readonly kind: 'intent'; readonly intent: SpeakingAudioUploadIntent }
  | { readonly kind: 'asset'; readonly asset: SpeakingAudioAsset }
  | { readonly kind: 'missing' };

export interface SpeakingAudioUploadOwner {
  readonly assetId: string;
  readonly organizationId: string;
  readonly endUserId: string;
  readonly environment: SpeakingAudioEnvironment;
}

export interface CompleteSpeakingAudioUploadIntentInput {
  readonly owner: SpeakingAudioUploadOwner;
  readonly now: () => Date;
  readonly legacyPublication?: boolean;
  readonly prepare: (
    intent: SpeakingAudioUploadIntent,
  ) => Promise<
    | { readonly kind: 'accepted'; readonly asset: SpeakingAudioAsset }
    | { readonly kind: 'refused'; readonly refusal: AppError }
    | { readonly kind: 'released' }
  >;
}

export type CompleteSpeakingAudioUploadIntentResult =
  | { readonly kind: 'created'; readonly asset: SpeakingAudioAsset }
  | { readonly kind: 'already_completed'; readonly asset: SpeakingAudioAsset }
  | { readonly kind: 'missing' }
  | { readonly kind: 'protocol_enabled' }
  | { readonly kind: 'refused'; readonly refusal: AppError }
  | { readonly kind: 'released' };

export interface SpeakingAudioPublicationReservation {
  readonly reservationId: string;
  readonly objectKey: string;
}

export interface SpeakingAudioPublicationResult {
  readonly asset: SpeakingAudioAsset;
  readonly created: boolean;
}

export interface SpeakingAudioCleanupCandidate {
  readonly kind: 'intent' | 'reservation';
  readonly candidateId: string;
  readonly assetId: string;
  readonly organizationId: string;
  readonly endUserId: string;
  readonly environment: SpeakingAudioEnvironment;
  readonly objectKey: string;
  readonly contentType?: SpeakingAudioContentType;
  readonly byteSize?: number;
  readonly createdAt: Date;
  readonly expiresAt: Date;
  readonly status: 'open' | 'rejected' | 'active' | 'abandoned';
  readonly reservationId?: string;
  readonly lastCleanedAt?: Date;
}

export interface SpeakingAudioUploadRepositoryPort {
  createIntent(intent: SpeakingAudioUploadIntent): Promise<void>;
  /**
   * Records the intent only while the Organization is within its ceilings, and
   * reports which ceiling refused it otherwise (#374). Counting and writing
   * happen under one per-organization lock, so two concurrent requests cannot
   * both observe headroom.
   */
  createIntentWithinCeiling(input: {
    readonly intent: SpeakingAudioUploadIntent;
    readonly decide: (
      holding: SpeakingAudioOrganizationHolding,
    ) => SpeakingAudioCeilingDecision;
  }): Promise<SpeakingAudioCeilingDecision>;
  findUpload(
    owner: SpeakingAudioUploadOwner,
  ): Promise<SpeakingAudioUploadLookup>;
  confirmRefreshableIntent(input: {
    readonly owner: SpeakingAudioUploadOwner;
    readonly now: Date;
  }): Promise<boolean>;
  removeRejectedIntent(owner: SpeakingAudioUploadOwner): Promise<void>;
  /** Holds the intent row lock while preparing storage and recording the asset. */
  completeIntent(
    input: CompleteSpeakingAudioUploadIntentInput,
  ): Promise<CompleteSpeakingAudioUploadIntentResult>;
  beginPublication?(input: {
    readonly owner: SpeakingAudioUploadOwner;
    readonly now: Date;
    readonly reservationTtlMs: number;
  }): Promise<
    | SpeakingAudioPublicationReservation
    | 'disabled'
    | 'published'
    | 'in_progress'
    | 'missing'
  >;
  finalizePublication?(input: {
    readonly owner: SpeakingAudioUploadOwner;
    readonly reservationId: string;
    readonly acceptedAt: Date;
    readonly retentionExpiresAt: Date;
  }): Promise<SpeakingAudioPublicationResult | undefined>;
  releasePublication?(input: {
    readonly owner: SpeakingAudioUploadOwner;
    readonly reservationId: string;
  }): Promise<void>;
  claimRefusal?(
    owner: SpeakingAudioUploadOwner,
    reservationId?: string,
  ): Promise<boolean>;
  listCleanupCandidates(input: {
    readonly expiredBefore: Date;
    readonly limit: number;
    readonly after?: { readonly createdAt: Date; readonly assetId: string };
  }): Promise<readonly SpeakingAudioUploadIntent[]>;
  removeCleanupCandidate(input: {
    readonly intent: SpeakingAudioUploadIntent;
    readonly expiredBefore: Date;
  }): Promise<boolean>;
  listDurableCleanupCandidates?(input: {
    readonly expiredBefore: Date;
    readonly limit: number;
    readonly after?: { readonly createdAt: Date; readonly assetId: string };
  }): Promise<readonly SpeakingAudioCleanupCandidate[]>;
  claimDurableCleanupCandidate?(input: {
    readonly candidate: SpeakingAudioCleanupCandidate;
    readonly orphanBefore: Date;
    readonly claimId: string;
    readonly leaseMs: number;
  }): Promise<boolean>;
  removeDurableCleanupCandidate?(input: {
    readonly candidate: SpeakingAudioCleanupCandidate;
    readonly expiredBefore: Date;
    readonly claimId: string;
  }): Promise<boolean>;
  /**
   * Assets whose staging object still needs deleting after acceptance
   * (#2049). `stagingCleanupDone` clears the obligation idempotently, so an
   * already absent staging key is a successful cleanup.
   */
  stagingCleanupCandidates?(input: {
    readonly limit: number;
  }): Promise<
    readonly {
      readonly assetId: string;
      readonly organizationId: string;
      readonly environment: SpeakingAudioEnvironment;
    }[]
  >;
  stagingCleanupDone?(input: {
    readonly assetId: string;
    readonly organizationId: string;
    readonly environment: SpeakingAudioEnvironment;
  }): Promise<boolean>;
  markStagingCleanupPending?(input: {
    readonly assetId: string;
    readonly organizationId: string;
    readonly environment: SpeakingAudioEnvironment;
  }): Promise<void>;
}

export interface SpeakingAudioAssetStoragePort {
  readObject(
    input: {
      readonly environment: SpeakingAudioEnvironment;
      readonly objectKey: string;
      readonly contentType: SpeakingAudioContentType;
    },
    signal?: AbortSignal,
  ): Promise<SpeakingAudio>;
  createReadUrl?(input: {
    readonly environment: SpeakingAudioEnvironment;
    readonly objectKey: string;
  }): Promise<string>;
  createUploadUrl(input: {
    readonly environment: SpeakingAudioEnvironment;
    readonly objectKey: string;
    readonly contentType: SpeakingAudioContentType;
    readonly byteSize: number;
  }): Promise<{ readonly url: string; readonly expiresAt: Date }>;
  describeObject(
    input: {
      readonly environment: SpeakingAudioEnvironment;
      readonly objectKey: string;
    },
    signal?: AbortSignal,
  ): Promise<
    | {
        readonly contentType: string | undefined;
        readonly byteSize: number | undefined;
      }
    | undefined
  >;
  copyObject(
    input: {
      readonly environment: SpeakingAudioEnvironment;
      readonly sourceObjectKey: string;
      readonly destinationObjectKey: string;
    },
    signal?: AbortSignal,
  ): Promise<void>;
  deleteObject(
    input: {
      readonly environment: SpeakingAudioEnvironment;
      readonly objectKey: string;
    },
    signal?: AbortSignal,
  ): Promise<void>;
}

/** One stored audio row a subject erasure may remove (#2259). */
export interface SpeakingAudioErasureCandidate {
  readonly kind: 'intent' | 'asset';
  readonly assetId: string;
  readonly organizationId: string;
  readonly endUserId: string;
  readonly environment: SpeakingAudioEnvironment;
  readonly objectKey: string;
  readonly status: 'open' | 'rejected' | 'accepted';
  readonly expiresAt: Date;
  readonly publicationLeaseExpiresAt: Date | null;
}

/** Subject-scoped audio erasure over one connected runtime database. */
export interface SpeakingAudioErasureRepositoryPort {
  erasureCandidates(
    subject: ErasureSubject,
    limit: number,
  ): Promise<readonly SpeakingAudioErasureCandidate[]>;
  /** Intents and assets the subject still has in this database. */
  countByEndUser(subject: ErasureSubject): Promise<number>;
  /** Removes the row only if it is still the candidate the caller erased. */
  removeErasedAudio(
    candidate: SpeakingAudioErasureCandidate,
    now: Date,
  ): Promise<boolean>;
}

/**
 * What a caller is granted for one upload: the object to send bytes to, and
 * the two separate deadlines that bound it. `uploadUrlExpiresAt` is the
 * signature's life and is the one a refresh replaces; `intentExpiresAt` is
 * the intent's own life and no refresh extends it.
 */
export interface SpeakingAudioUploadGrant {
  readonly assetId: string;
  readonly objectKey: string;
  readonly contentType: SpeakingAudioContentType;
  readonly byteSize: number;
  readonly uploadUrl: string;
  readonly uploadUrlExpiresAt: Date;
  readonly intentExpiresAt: Date;
}

export interface SpeakingAudioUploadServicePort {
  requestUpload(input: {
    readonly context: RequestContext;
    readonly contentType: string;
    readonly byteSize: number;
  }): Promise<SpeakingAudioUploadGrant>;
  refreshUpload(input: {
    readonly context: RequestContext;
    readonly assetId: string;
  }): Promise<SpeakingAudioUploadGrant>;
  completeUpload(input: {
    readonly context: RequestContext;
    readonly assetId: string;
  }): Promise<{
    readonly asset: SpeakingAudioAsset;
    readonly created: boolean;
  }>;
}

export const SPEAKING_AUDIO_UPLOAD_REPOSITORY = Symbol(
  'SPEAKING_AUDIO_UPLOAD_REPOSITORY',
);
export const SPEAKING_AUDIO_ASSET_STORAGE = Symbol(
  'SPEAKING_AUDIO_ASSET_STORAGE',
);
export const SPEAKING_AUDIO_UPLOAD_SERVICE = Symbol(
  'SPEAKING_AUDIO_UPLOAD_SERVICE',
);
export const SPEAKING_AUDIO_UPLOAD_CLOCK = Symbol(
  'SPEAKING_AUDIO_UPLOAD_CLOCK',
);
