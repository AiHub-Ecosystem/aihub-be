import type { RequestContext } from '@/common/request-context/request-context';

import type { DurableApiKeyStatus } from '@/modules/identity/api-keys/application/authentication/api-key-authenticator.port';

export interface CreateOrganizationApiKeyRecordInput {
  readonly context: RequestContext;
  readonly organizationId: string;
  /** The acting AIHUB User Account, recorded as the Organization Audit Event's actor. */
  readonly actorUserId: string;
  readonly apiKeyId: string;
  /** Lowercase hex SHA-256 of the raw credential; the raw value never arrives here. */
  readonly keyHash: string;
  readonly keyPrefix: string;
  readonly name: string;
  readonly scopes: readonly string[];
  readonly allowedEnvironments: readonly string[];
  readonly expiresAt: Date | null;
  /**
   * The Entitlements the requested Scopes imply. The store checks them against
   * the Organization inside the same locked transaction that enforces the
   * active-key limit, so both guards see one consistent Organization row.
   */
  readonly requiredEntitlements: readonly string[];
  readonly activeKeyLimit: number;
  /** The application's clock, read by the store once it holds its lock. */
  readonly now: () => Date;
}

export type CreateOrganizationApiKeyRecordResult =
  | { readonly kind: 'created'; readonly createdAt: Date }
  /** The supplied expiry passed before the store held its lock. */
  | { readonly kind: 'expiry_elapsed' }
  | { readonly kind: 'entitlements_missing' }
  | { readonly kind: 'limit_reached' }
  | { readonly kind: 'organization_unavailable' }
  /** The caller's Membership no longer admits this surface (ADR-0027 as amended). */
  | { readonly kind: 'caller_not_authorized' };

/** Keyset position in the newest-first inventory order (ADR-0251). */
export interface ApiKeyListPosition {
  readonly createdAt: Date;
  readonly id: string;
}

export interface ListOrganizationApiKeysInput {
  readonly context: RequestContext;
  readonly organizationId: string;
  /** Rows to return; callers inflated by one ask for `limit + 1` to detect a following page. */
  readonly limit: number;
  /** Keyset position: rows strictly after this pair in newest-first order. */
  readonly after?: ApiKeyListPosition;
}

export interface FindApiKeyRecordInput {
  readonly context: RequestContext;
  readonly organizationId: string;
  readonly apiKeyId: string;
}

/**
 * One durable key as the management surface reads it. `status` is the column,
 * not the status the API publishes: an expired key still reads `active` here,
 * and the published lifecycle is derived from `expiresAt` in the domain.
 *
 * ADR-0027 as amended: `createdByUsername` and `lastRotatedByUsername` are who handled the
 * key, so a removed manager's credentials are attributable rather than only
 * traceable through an audit event that is pruned years earlier.
 */
export interface OrganizationApiKeyRecord {
  readonly apiKeyId: string;
  readonly name: string;
  readonly keyPrefix: string;
  readonly scopes: readonly string[];
  readonly allowedEnvironments: readonly string[];
  readonly status: DurableApiKeyStatus;
  readonly expiresAt: Date | null;
  readonly lastUsedAt: Date | null;
  readonly createdAt: Date;
  readonly createdByUsername: string | null;
  readonly lastRotatedByUsername: string | null;
}

/**
 * A freshly minted key as the application returns it: the raw `apiKey` is
 * disclosed exactly once, here. Creation and rotation differ only in
 * `lastRotatedByUsername`, which their own result types narrow.
 */
export interface MintedOrganizationApiKey {
  readonly apiKey: string;
  readonly id: string;
  readonly organizationId: string;
  readonly name: string;
  readonly keyPrefix: string;
  readonly scopes: readonly string[];
  readonly allowedEnvironments: readonly string[];
  readonly expiresAt: Date | null;
  readonly createdAt: Date;
  /** The creator, by immutable username (ADR-0027 as amended). */
  readonly createdByUsername: string | null;
}

export interface RotateOrganizationApiKeyRecordInput {
  readonly context: RequestContext;
  readonly organizationId: string;
  /** The acting AIHUB User Account, recorded as the Organization Audit Event's actor. */
  readonly actorUserId: string;
  /** The key being retired. */
  readonly apiKeyId: string;
  readonly replacementId: string;
  /** Lowercase hex SHA-256 of the replacement; the raw value never arrives here. */
  readonly keyHash: string;
  readonly keyPrefix: string;
  /** The retired key's stored allowlist the replacement was selected from. */
  readonly retiredAllowedEnvironments: readonly string[];
  /** The environments the replacement keeps. */
  readonly replacementAllowedEnvironments: readonly string[];
  /**
   * The acting account's username, reported as the replacement's last rotator.
   * Null when the store does not publish the caller's username; the view then
   * reports unknown rather than naming an account.
   */
  readonly rotatedByUsername: string | null;
  /**
   * The application's clock, not a moment: the store reads it once it holds the
   * key lock, so an expiry that passed while the request waited is seen. The
   * database's clock never settles the rule; its canonical form is
   * `apiKeyStatus` in the domain.
   */
  readonly now: () => Date;
}

export type RotateOrganizationApiKeyRecordResult =
  | {
      readonly kind: 'rotated';
      /** Lowercase hex SHA-256 of the retired key, for the cache purge only. */
      readonly retiredKeyHash: string;
      readonly name: string;
      readonly scopes: readonly string[];
      readonly allowedEnvironments: readonly string[];
      readonly expiresAt: Date | null;
      readonly createdAt: Date;
      readonly createdByUsername: string | null;
      readonly lastRotatedByUsername: string | null;
    }
  | { readonly kind: 'key_not_found' }
  | { readonly kind: 'key_not_rotatable' }
  | { readonly kind: 'organization_unavailable' }
  /** The caller's Membership no longer admits this surface (ADR-0027 as amended). */
  | { readonly kind: 'caller_not_authorized' };

export interface RevokeOrganizationApiKeyRecordInput {
  readonly context: RequestContext;
  readonly organizationId: string;
  /** The acting AIHUB User Account, recorded as the Organization Audit Event's actor. */
  readonly actorUserId: string;
  readonly apiKeyId: string;
  /** The application's clock, so the database's never decides `revoked_at`. */
  readonly now: Date;
}

/**
 * `revoked` covers both the request that withdrew the key and the repeat that
 * found it already withdrawn: revocation is state-idempotent, and the hash
 * comes back either way so the repeat can still purge a cache entry an earlier
 * purge may have failed to remove.
 */
export type RevokeOrganizationApiKeyRecordResult =
  | {
      readonly kind: 'revoked';
      readonly keyHash: string;
      readonly key: OrganizationApiKeyRecord;
    }
  | { readonly kind: 'key_not_found' }
  | { readonly kind: 'organization_unavailable' }
  /** The caller's Membership no longer admits this surface (ADR-0027 as amended). */
  | { readonly kind: 'caller_not_authorized' };

/**
 * The creation write on its own: `CreateOrganizationApiKey` depends on this
 * narrow port instead of the full management port, so its test double fakes
 * exactly the operation it calls.
 */
export interface OrganizationApiKeyCreationRecordPort {
  createApiKey(
    input: CreateOrganizationApiKeyRecordInput,
  ): Promise<CreateOrganizationApiKeyRecordResult>;
}

export interface OrganizationApiKeyPort
  extends OrganizationApiKeyCreationRecordPort {
  listApiKeys(
    input: ListOrganizationApiKeysInput,
  ): Promise<readonly OrganizationApiKeyRecord[]>;
  /**
   * The active record rotation reads to choose the replacement's environment.
   * Deliberately not the inventory read: internal keys stay findable here
   * exactly as they were when rotation scanned the unfiltered list, because
   * their rotation rule belongs to #937, not to this port (ADR-0251).
   */
  findApiKeyRecord(
    input: FindApiKeyRecordInput,
  ): Promise<OrganizationApiKeyRecord | undefined>;
  rotateApiKey(
    input: RotateOrganizationApiKeyRecordInput,
  ): Promise<RotateOrganizationApiKeyRecordResult>;
  revokeApiKey(
    input: RevokeOrganizationApiKeyRecordInput,
  ): Promise<RevokeOrganizationApiKeyRecordResult>;
}

export const ORGANIZATION_API_KEY = Symbol('ORGANIZATION_API_KEY');
