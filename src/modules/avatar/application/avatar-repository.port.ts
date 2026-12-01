import type { Avatar } from '@/modules/avatar/domain/avatar';

/**
 * One presigned upload URL an account holds and has not consumed yet. It is
 * the only durable record of an outstanding grant, so the number of open URLs
 * per account is a counted fact rather than an estimate (#374).
 */
export interface AvatarUploadGrantRecord {
  readonly assetId: string;
  readonly objectKey: string;
  readonly expiresAt: Date;
}

/**
 * The two ceilings one grant is judged against, plus the window the issuance
 * one counts over. They always travel together, so they are one type.
 */
export interface AvatarUploadGrantLimits {
  readonly openLimit: number;
  readonly issuanceLimit: number;
  readonly issuanceWindowMs: number;
}
/**
 * `recorded` wrote the Avatar. `already_recorded` found this same asset already
 * recorded for the account, which is a repeated completion. `exists` means the
 * account already has a different Avatar.
 */
export type RecordAvatarResult =
  | { readonly kind: 'recorded'; readonly avatar: Avatar }
  | { readonly kind: 'already_recorded'; readonly avatar: Avatar }
  | { readonly kind: 'exists' };

/**
 * What one accepted Avatar change records about itself (#429). It carries no
 * image content and no URL: the asset id already names the published object.
 * The account acting is the account whose Avatar changes, so one id is enough.
 */
export interface AvatarAuditEvent {
  readonly action: 'avatar.set' | 'avatar.replaced' | 'avatar.removed';
  readonly assetId: string;
  readonly requestId: string;
  readonly occurredAt: Date;
}

/**
 * Durable, and at most one Avatar per account: the database enforces it. Every
 * change is conditional on the Avatar the caller last read, so two concurrent
 * changes cannot both apply.
 */
export interface AvatarRepositoryPort {
  /** Serializes completion's storage publication and record write per account. */
  withUserLock<T>(
    userId: string,
    operation: (repository: AvatarRepositoryPort) => Promise<T>,
  ): Promise<T>;
  findByUser(userId: string): Promise<Avatar | undefined>;
  /** Holds the account row shared until the caller's Avatar transaction ends. */
  lockAccountStatus(userId: string): Promise<string | undefined>;
  /** Commits independently of the lock transaction before a public PUT can start. */
  reservePublicWrite(objectKey: string): Promise<boolean>;
  settlePublicWrite(objectKey: string): Promise<void>;
  hasPendingPublicWrite(prefix: string): Promise<boolean>;
  /** Deletes closed-account records without attributing an Avatar action to its former user. */
  eraseClosedAvatarRecords(
    userId: string,
    assetId: string | undefined,
  ): Promise<boolean>;
  /**
   * The account's grants that are still uncompleted and unexpired at `now`.
   * A grant past its URL lifetime cannot be used, so it holds no slot.
   */
  openUploadGrants(
    userId: string,
    now: Date,
  ): Promise<readonly AvatarUploadGrantRecord[]>;
  /**
   * Records a grant, then reports whether the account is within `limit` open
   * grants and `issuanceLimit` grants in the window. `false` means the caller
   * must not hand the URL out; the whole check and the write happen under one
   * per-account lock so concurrent requests cannot both pass.
   */
  grantUpload(
    grant: AvatarUploadGrantRecord & {
      readonly userId: string;
      readonly createdAt: Date;
    },
    limits: AvatarUploadGrantLimits,
  ): Promise<boolean>;
  /**
   * Drops the grant's open state when completion consumes it. Idempotent: a
   * grant already gone (expired, swept, or consumed twice) is not an error.
   * The issuance window still counts it, so consuming a slot never restores
   * issuance headroom.
   */
  consumeUploadGrant(userId: string, assetId: string): Promise<void>;
  /** Which of these object keys an Avatar record currently names. */
  recordedObjectKeys(
    objectKeys: readonly string[],
  ): Promise<ReadonlySet<string>>;
  /** Records an account's first Avatar, and its audit event with it. */
  record(avatar: Avatar, audit: AvatarAuditEvent): Promise<RecordAvatarResult>;
  /**
   * Swaps in `avatar` only while the account's record still names
   * `previousAssetId`; `false` when it no longer does. The audit event is
   * written only when the swap applies.
   */
  replace(
    previousAssetId: string,
    avatar: Avatar,
    audit: AvatarAuditEvent,
  ): Promise<boolean>;
  /**
   * Removes the record only while it still names `assetId`; `false` when it no
   * longer does. The audit event is written only when the removal applies.
   */
  remove(
    userId: string,
    assetId: string,
    audit: AvatarAuditEvent,
  ): Promise<boolean>;
}

export const AVATAR_REPOSITORY = Symbol('AVATAR_REPOSITORY');
