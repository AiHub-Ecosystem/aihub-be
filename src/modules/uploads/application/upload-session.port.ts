import type { RequestContext } from '@/common/request-context/request-context';
import type {
  PublishedUploadSession,
  UploadSessionCleanupCandidate,
  UploadSessionEnvironment,
  UploadSessionIntent,
  UploadSessionLookup,
  UploadSessionOwner,
} from '@/modules/uploads/domain/upload-session';

export interface UploadSessionGrant<C extends string = string> {
  readonly assetId: string;
  readonly contentType: C;
  readonly byteSize: number;
  readonly uploadUrl: string;
  readonly uploadFields: Readonly<Record<string, string>>;
  readonly uploadUrlExpiresAt: Date;
  readonly intentExpiresAt: Date;
}

export interface UploadSessionPublicationReservation {
  readonly kind: 'started';
  readonly reservationId: string;
  readonly publishedKey: string;
  /** The attempt's own object key, when the feature uses generation keys. */
  readonly generationKey?: string;
}

export interface UploadSessionRepositoryPort<
  C extends string = string,
  E extends string = UploadSessionEnvironment,
  P extends PublishedUploadSession<C, E> = PublishedUploadSession<C, E>,
> {
  createIntent(
    intent: UploadSessionIntent<C, E>,
    rateWindowMs?: number,
  ): Promise<boolean>;
  findUpload(
    owner: UploadSessionOwner<E>,
  ): Promise<UploadSessionLookup<C, E, P>>;
  rejectIntent(
    owner: UploadSessionOwner<E>,
    now: Date,
    cleaned?: boolean,
  ): Promise<void>;
  claimRefusal?(
    owner: UploadSessionOwner<E>,
    reservationId?: string,
  ): Promise<boolean | undefined>;
  beginPublication(input: {
    readonly owner: UploadSessionOwner<E>;
    readonly now: Date;
    readonly rateWindowMs?: number;
  }): Promise<
    | 'started'
    | UploadSessionPublicationReservation
    | 'published'
    | 'limited'
    | 'in_progress'
    | 'missing'
  >;
  markPublished(input: {
    readonly owner: UploadSessionOwner<E>;
    readonly now: Date;
    readonly publicationStartedAt: Date;
    readonly imageUrl: string;
    readonly requestId?: string;
    readonly contentType?: C;
    readonly byteSize?: number;
    readonly reservationId?: string;
  }): Promise<P | 'revoked' | undefined>;
  releasePublication(
    owner: UploadSessionOwner<E>,
    publicationStartedAt: Date,
    reservationId?: string,
    beforeStorageWrite?: boolean,
    /**
     * The object write's outcome is unknown (it rejected, it did not prove it
     * wrote nothing): the release keeps a durable marker instead of reading
     * as settled (#1206).
     */
    unresolved?: boolean,
  ): Promise<void>;
}

/** The lifecycle a sweep needs; a feature implements it only when it sweeps. */
export type UploadSessionCleanupOutcome = 'deleted' | 'skipped' | 'failed';

export interface UploadSessionCleanupRepositoryPort<
  E extends string = UploadSessionEnvironment,
> {
  cleanupCandidates(input: {
    readonly now: Date;
    readonly orphanBefore: Date;
    readonly limit: number;
    readonly after?: { readonly createdAt: Date; readonly assetId: string };
  }): Promise<readonly UploadSessionCleanupCandidate<E>[]>;
  /**
   * Deletes the candidate's objects and then its durable record. `false` keeps
   * it for a later sweep; a failed object deletion must not remove the record.
   */
  removeCleanupCandidate(
    candidate: UploadSessionCleanupCandidate<E>,
    storage: UploadSessionCleanupStoragePort<E>,
  ): Promise<UploadSessionCleanupOutcome>;
  claimCleanupCandidate?(
    candidate: UploadSessionCleanupCandidate<E>,
    now: Date,
  ): Promise<UploadSessionCleanupCandidate<E> | undefined>;
}

export interface UploadSessionCleanupStoragePort<
  E extends string = UploadSessionEnvironment,
> {
  deleteStagingObject(input: {
    readonly environment: E;
    readonly stagingKey: string;
  }): Promise<void>;
  deletePublishedObject(input: {
    readonly environment: E;
    readonly publishedKey: string;
  }): Promise<void>;
  listPublishedKeysUnder?(input: {
    readonly environment: E;
    readonly prefix: string;
  }): Promise<readonly string[]>;
}

export interface UploadSessionStoragePort<
  C extends string = string,
  E extends string = UploadSessionEnvironment,
> {
  createUploadUrl(input: {
    readonly environment: E;
    readonly stagingKey: string;
    readonly contentType: C;
    readonly byteSize: number;
  }): Promise<{
    readonly url: string;
    readonly fields: Readonly<Record<string, string>>;
    readonly expiresAt: Date;
  }>;
  inspectObject(
    input: {
      readonly environment: E;
      readonly stagingKey: string;
      readonly contentType?: C;
      readonly byteSize: number;
    },
    signal?: AbortSignal,
  ): Promise<
    | {
        readonly contentType: C | undefined;
        readonly byteSize: number | undefined;
        readonly bytes: Uint8Array;
        readonly lastModified?: Date;
        readonly etag?: string;
      }
    | undefined
  >;
  publishObject(
    input: {
      readonly environment: E;
      readonly stagingKey: string;
      readonly publishedKey: string;
      readonly contentType: C;
      readonly bytes: Uint8Array;
      readonly byteSize?: number;
    },
    signal?: AbortSignal,
  ): Promise<void>;
  publicUrl(input: {
    readonly environment: E;
    readonly publishedKey: string;
  }): string;
  /**
   * Copies a generation object to the public key server-side after the
   * publication is committed (#1206). A feature without generation keys
   * omits it, and the service then publishes straight to the public key.
   */
  promoteObject?(
    input: {
      readonly environment: E;
      readonly sourceKey: string;
      readonly publishedKey: string;
    },
    signal?: AbortSignal,
  ): Promise<void>;
  /** Features with more than one staged key replace the refusal cleanup here. */
  deleteRefusedObject?(
    intent: UploadSessionIntent<C, E>,
    signal: AbortSignal,
  ): Promise<boolean>;
  deleteStagingObject(
    input: { readonly environment: E; readonly stagingKey: string },
    signal?: AbortSignal,
  ): Promise<void>;
  deletePublishedObject(
    input: { readonly environment: E; readonly publishedKey: string },
    signal?: AbortSignal,
  ): Promise<void>;
  /**
   * Keys stored under a prefix, for sweeping objects a row no longer names
   * (#1206). A feature that never writes extra keys omits it.
   */
  listPublishedKeysUnder?(
    input: { readonly environment: E; readonly prefix: string },
    signal?: AbortSignal,
  ): Promise<readonly string[]>;
}

export interface UploadSessionServicePort<
  C extends string = string,
  E extends string = UploadSessionEnvironment,
  P extends PublishedUploadSession<C, E> = PublishedUploadSession<C, E>,
> {
  create(input: {
    readonly context: RequestContext;
    readonly contentType: string;
    readonly byteSize: number;
  }): Promise<UploadSessionGrant<C>>;
  refresh(input: {
    readonly context: RequestContext;
    readonly assetId: string;
  }): Promise<UploadSessionGrant<C>>;
  complete(input: {
    readonly context: RequestContext;
    readonly assetId: string;
  }): Promise<P>;
}
