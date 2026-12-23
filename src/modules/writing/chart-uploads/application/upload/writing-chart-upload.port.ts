import type { RequestContext } from '@/common/request-context/request-context';
import type { ErasureSubject } from '@/modules/privacy/public/erasure-subject';
import type {
  WritingChartAsset,
  WritingChartContentType,
  WritingChartEnvironment,
  WritingChartUploadIntent,
} from '@/modules/writing/chart-uploads/domain/writing-chart-upload';

export interface WritingChartUploadOwner {
  readonly assetId: string;
  readonly organizationId: string;
  readonly endUserId: string;
  readonly environment: WritingChartEnvironment;
}

export type WritingChartUploadLookup =
  | { readonly kind: 'intent'; readonly intent: WritingChartUploadIntent }
  | { readonly kind: 'asset'; readonly asset: WritingChartAsset }
  | { readonly kind: 'missing' };

export interface WritingChartCleanupCandidate {
  readonly kind: 'intent' | 'asset';
  readonly assetId: string;
  readonly organizationId: string;
  readonly environment: WritingChartEnvironment;
  readonly stagingKey: string;
  readonly publishedKey: string;
  readonly createdAt: Date;
}

export interface WritingChartUploadRepositoryPort {
  createIntent(intent: WritingChartUploadIntent): Promise<boolean>;
  findUpload(owner: WritingChartUploadOwner): Promise<WritingChartUploadLookup>;
  rejectIntent(owner: WritingChartUploadOwner, now: Date): Promise<void>;
  beginPublication(input: {
    readonly owner: WritingChartUploadOwner;
    readonly now: Date;
  }): Promise<
    | 'published'
    | 'limited'
    | 'in_progress'
    | 'missing'
    | {
        readonly kind: 'started';
        /** The attempt's key, also its reservation identity. */
        readonly reservationId: string;
        /** The stable public key the attempt's object is copied to. */
        readonly publishedKey: string;
        readonly generationKey: string;
      }
  >;
  /**
   * `revoked` when an operator revoked the asset after its reservation: the
   * row is rejected and the caller removes the object it wrote (#1206).
   */
  markPublished(input: {
    readonly owner: WritingChartUploadOwner;
    readonly now: Date;
    /** The timestamp used by the successful begin attempt. */
    readonly publicationStartedAt: Date;
    readonly imageUrl: string;
  }): Promise<WritingChartAsset | 'revoked' | undefined>;
  releasePublication(
    owner: WritingChartUploadOwner,
    publicationStartedAt: Date,
    reservationId?: string,
    beforeStorageWrite?: boolean,
    /** The object write has no known outcome; keep it discoverable (#1206). */
    unresolved?: boolean,
  ): Promise<void>;
  cleanupCandidates(input: {
    readonly now: Date;
    readonly orphanBefore: Date;
    readonly limit: number;
    readonly after?: { readonly createdAt: Date; readonly assetId: string };
  }): Promise<readonly WritingChartCleanupCandidate[]>;
  removeCleanupCandidate(
    candidate: WritingChartCleanupCandidate,
  ): Promise<boolean>;
}

export interface WritingChartErasureCandidate extends WritingChartUploadOwner {
  readonly stagingKey: string;
  readonly publishedKey: string;
  /** The last attempt's own key, which erasure must delete too (#1206). */
  readonly generationKey: string | null;
  readonly status: WritingChartUploadIntent['status'] | 'published';
  readonly expiresAt: Date;
  readonly publicationStartedAt: Date | null;
}

/** Writing chart erasure (#1550) over one connected database. */
export interface WritingChartErasureRepositoryPort {
  /** Every upload of the pair, whatever its `environment` value. */
  erasureCandidates(
    subject: ErasureSubject,
    limit: number,
  ): Promise<readonly WritingChartErasureCandidate[]>;
  /** Uploads of the pair still recorded, whatever their `environment`. */
  countByEndUser(subject: ErasureSubject): Promise<number>;
  /**
   * Deletes the row once its objects are gone. Under the publication lock it
   * returns `pending` instead when `hasWritingChartErasureStateChanged` or
   * `isWritingChartErasurePending` holds, because a writer may have put an
   * object back.
   */
  removeErasedUpload(
    candidate: WritingChartErasureCandidate,
    now: Date,
  ): Promise<'deleted' | 'pending' | 'absent'>;
}

export interface WritingChartUploadStoragePort {
  createUploadUrl(input: {
    readonly environment: WritingChartEnvironment;
    readonly stagingKey: string;
    readonly contentType: WritingChartContentType;
    readonly byteSize: number;
  }): Promise<{
    readonly url: string;
    readonly fields: Readonly<Record<string, string>>;
    readonly expiresAt: Date;
  }>;
  inspectObject(
    input: {
      readonly environment: WritingChartEnvironment;
      readonly stagingKey: string;
      readonly byteSize: number;
    },
    signal?: AbortSignal,
  ): Promise<
    | {
        readonly contentType: WritingChartContentType | undefined;
        readonly byteSize: number | undefined;
        readonly bytes: Uint8Array;
      }
    | undefined
  >;
  publishObject(
    input: {
      readonly environment: WritingChartEnvironment;
      readonly stagingKey: string;
      readonly publishedKey: string;
      readonly contentType: WritingChartContentType;
      readonly bytes: Uint8Array;
    },
    signal?: AbortSignal,
  ): Promise<void>;
  publicUrl(input: {
    readonly environment: WritingChartEnvironment;
    readonly publishedKey: string;
  }): string;
  /**
   * Copies a generation object to the public key server-side, once the
   * publication is committed and still not revoked (#1206). Optional so the
   * shared uploads core can drive a feature without it.
   */
  promoteObject?(
    input: {
      readonly environment: WritingChartEnvironment;
      readonly sourceKey: string;
      readonly publishedKey: string;
    },
    signal?: AbortSignal,
  ): Promise<void>;
  /** Keys under a published prefix, for sweeping unnamed leftovers (#1206). */
  listPublishedKeysUnder?(
    input: {
      readonly environment: WritingChartEnvironment;
      readonly prefix: string;
    },
    signal?: AbortSignal,
  ): Promise<readonly string[]>;
  deleteStagingObject(
    input: {
      readonly environment: WritingChartEnvironment;
      readonly stagingKey: string;
    },
    signal?: AbortSignal,
  ): Promise<void>;
  deletePublishedObject(
    input: {
      readonly environment: WritingChartEnvironment;
      readonly publishedKey: string;
    },
    signal?: AbortSignal,
  ): Promise<void>;
}

export interface WritingChartUploadGrant {
  readonly assetId: string;
  readonly contentType: WritingChartContentType;
  readonly byteSize: number;
  readonly uploadUrl: string;
  readonly uploadFields: Readonly<Record<string, string>>;
  readonly uploadUrlExpiresAt: Date;
  readonly intentExpiresAt: Date;
}

export interface WritingChartUploadServicePort {
  create(input: {
    readonly context: RequestContext;
    readonly contentType: string;
    readonly byteSize: number;
  }): Promise<WritingChartUploadGrant>;
  refresh(input: {
    readonly context: RequestContext;
    readonly assetId: string;
  }): Promise<WritingChartUploadGrant>;
  complete(input: {
    readonly context: RequestContext;
    readonly assetId: string;
  }): Promise<WritingChartAsset>;
}

export const WRITING_CHART_UPLOAD_REPOSITORY = Symbol(
  'WRITING_CHART_UPLOAD_REPOSITORY',
);
export const WRITING_CHART_UPLOAD_STORAGE = Symbol(
  'WRITING_CHART_UPLOAD_STORAGE',
);
export const WRITING_CHART_UPLOAD_SERVICE = Symbol(
  'WRITING_CHART_UPLOAD_SERVICE',
);
export const WRITING_CHART_UPLOAD_CLOCK = Symbol('WRITING_CHART_UPLOAD_CLOCK');
