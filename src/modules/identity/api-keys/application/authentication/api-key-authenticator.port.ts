import type { ApiKeyCacheInvalidationSeam } from '@/common/observability/metrics/redis-unavailable-metric';
import type { AihubEnvironment } from '@/common/request-context/aihub-environment';

export interface ApiKeyCredential {
  readonly value: string;
  readonly environment: AihubEnvironment;
  readonly clientIp: string;
  /** True reads durable state; false uses the cache, overriding Sandbox's fresh default. */
  readonly forceFresh?: boolean;
}

export interface AuthenticatedApiKey {
  readonly organizationId: string;
  readonly apiKeyId: string;
  readonly trialUserId?: string;
  readonly environment: AihubEnvironment;
  readonly scopes: readonly string[];
  /** Organization's commercial allowance, shared by all of its API keys. */
  readonly rateLimitRpm: number;
  /** Sandbox requests also spend this separate per-key cap. */
  readonly sandboxRateLimitRpm?: number;
  readonly maxConcurrent: number;
  readonly monthlyRequestQuota: number | null;
  readonly hardStopOnQuota: boolean;
  /** The durable environment binding; a display prefix never authorizes. */
  readonly allowedEnvironments: readonly string[];
}

import type { OrganizationStatus } from '@/modules/identity/organizations/application/organization-status.port';
/** The lifecycle the `api_keys` column holds. Expiry is not one of its
 * values: an expired key still reads `active` here, and the status the API
 * publishes is derived from the key's expiry moment in the domain. */
export type DurableApiKeyStatus = 'active' | 'revoked';

export interface ApiKeyRecord {
  readonly organizationId: string;
  readonly apiKeyId: string;
  readonly trialUserId?: string;
  readonly organizationStatus: OrganizationStatus;
  readonly status: DurableApiKeyStatus;
  readonly scopes: readonly string[];
  readonly entitlements: readonly string[];
  readonly allowedEnvironments: readonly string[];
  readonly expiresAt: Date | null;
  readonly rateLimitRpm: number;
  readonly maxConcurrent: number;
  readonly monthlyRequestQuota: number | null;
  readonly hardStopOnQuota: boolean;
}

export interface ApiKeyRepositoryPort {
  findByHash(hashHex: string): Promise<ApiKeyRecord | null>;
  touchLastUsed(
    organizationId: string,
    apiKeyId: string,
    usedAt: Date,
  ): Promise<void>;
}

/** Best-effort last-used telemetry is recorded at most once per minute. */
export const API_KEY_LAST_USED_THROTTLE_MS = 60_000;

export const API_KEY_REPOSITORY = Symbol('API_KEY_REPOSITORY');

/**
 * Positive-fill authority captured before a durable lookup: the fill's deadline
 * and the invalidation sequence it must not predate once a fence is lost.
 */
export interface ApiKeyCacheFillTicket {
  /** Epoch wall-clock freshness metadata shared with Redis and N-1 readers. */
  readonly freshUntil: number;
  /**
   * Process-relative elapsed deadline bounding the local tier. Absent on
   * legacy/N-1 tickets, whose fill falls back to a capped wall remainder.
   */
  readonly elapsedFreshUntil?: number;
  readonly invalidationSequence: number;
}

export interface ApiKeyCachePort {
  /** undefined = cache miss, null = cached negative lookup. */
  get(hashHex: string): Promise<ApiKeyRecord | null | undefined>;
  /** Taken before the durable lookup whose result the fill will cache. */
  beginPositiveFill(): ApiKeyCacheFillTicket;
  set(
    hashHex: string,
    record: ApiKeyRecord,
    ticket: ApiKeyCacheFillTicket,
  ): Promise<void>;
  setMiss(hashHex: string): Promise<void>;
  delete(
    hashHex: string,
    invalidationSeam?: ApiKeyCacheInvalidationSeam,
  ): Promise<void>;
}

export const API_KEY_CACHE = Symbol('API_KEY_CACHE');

/**
 * The Redis entries one API key hash can occupy. These names are part of the
 * cache contract rather than of the Redis adapter, so the operator commands
 * that purge a key from outside the gateway read them from here and cannot
 * drift from what the gateway writes.
 */
export function apiKeyCacheKey(hashHex: string): string {
  return `aihub:v1:key:${hashHex}`;
}

/** The negative-lookup entry; a purge must remove it too. */
export function apiKeyCacheMissKey(hashHex: string): string {
  return `aihub:v1:key:miss:${hashHex}`;
}

/**
 * Presence-only invalidation tombstone for one API-key hash. Its value is an
 * unsigned `'1'` because forging one can only refuse caching and force fresh
 * PostgreSQL reads, never admit a key. Lives 120 s (twice the 60 s positive
 * TTL) to outlast any in-flight fill across processes and clock skew.
 */
export const API_KEY_CACHE_TOMBSTONE_TTL_SECONDS = 120;
export const API_KEY_CACHE_TOMBSTONE_VALUE = '1';

export function apiKeyCacheTombstoneKey(hashHex: string): string {
  return `aihub:v1:key:tombstone:${hashHex}`;
}

/** Deployment-wide uncached lookup rate and burst (#1511). */
export const API_KEY_LOOKUP_BUDGET_PER_SECOND = 100;
export const API_KEY_LOOKUP_BUDGET_BURST = 50;

/** Keep each process's outage ceiling low while Redis cannot coordinate workers. */
export const API_KEY_LOOKUP_FALLBACK_PER_SECOND = 5;
export const API_KEY_LOOKUP_FALLBACK_BURST = 5;

export function apiKeyLookupBudgetKey(): string {
  return 'aihub:v1:key:lookup-budget';
}

/**
 * Whether one uncached lookup is admitted. A refusal carries the window's
 * remaining time so the caller's `Retry-After` names when it clears.
 */
export interface ApiKeyLookupBudgetDecision {
  readonly allowed: boolean;
  readonly retryAfterMs?: number;
}

export interface AuthFailureCounterPort {
  get(ip: string): Promise<number>;
  recordFailure(ip: string): Promise<number>;
  consumeSandboxKeyLookup(hashHex: string): Promise<boolean>;
  consumeUncachedLookup(): Promise<ApiKeyLookupBudgetDecision>;
}

export const AUTH_FAILURE_COUNTER = Symbol('AUTH_FAILURE_COUNTER');

export interface ApiKeyAuthenticatorPort {
  authenticate(credentials: ApiKeyCredential): Promise<AuthenticatedApiKey>;
  authenticateByHash(input: {
    readonly hash: string;
    readonly environment: AihubEnvironment;
    /** True reads durable state instead of using the cache. */
    readonly forceFresh?: boolean;
  }): Promise<AuthenticatedApiKey>;
}

export const API_KEY_AUTHENTICATOR = Symbol('API_KEY_AUTHENTICATOR');
