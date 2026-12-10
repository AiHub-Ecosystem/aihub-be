import type { PublicJsonWebKeySet } from '@/modules/identity/organization-identity-configuration/application/organization-identity-config-repository.port';

/**
 * The longest a fetched key set may remain usable, however often a refresh
 * fails. A retry, cache read, slow write, or clock step never restarts it.
 */
export const JWKS_STALE_WINDOW_MS = 24 * 60 * 60 * 1_000;

export interface JwksCacheEntry {
  readonly jwks: PublicJsonWebKeySet;
  readonly freshUntil: number;
  readonly staleUntil: number;
}

export interface JwksRefreshLock {
  readonly acquired: boolean;
  readonly available: boolean;
  /**
   * Present when acquired; a publication must carry it back. When another
   * process holds the lease, this is the holder's token so a cold load may
   * publish under the live lease (still checked atomically at write time).
   */
  readonly ownerToken?: string;
}

export interface JwksCachePublication {
  readonly ownerToken: string;
  readonly freshUntilElapsed?: number;
  readonly staleUntilElapsed?: number;
}

export interface JwksCacheSnapshot {
  readonly generation: string;
  readonly entry?: JwksCacheEntry;
  /**
   * The process-local freshness deadline on the elapsed clock. Absent for a
   * shared entry this process has not read. Local reads prefer it so a wall
   * clock step cannot make a stale entry look fresh.
   */
  readonly freshUntilElapsed?: number;
}

export interface JwksCachePort {
  getJwks(
    organizationId: string,
    configVersion: string,
  ): Promise<JwksCacheSnapshot>;
  /**
   * Keeps the entry usable in this process even when the shared write fails;
   * a failed shared write does not reject (#2111). Returns false when a
   * publication was fenced out by a newer refresh owner.
   */
  setJwks(
    organizationId: string,
    configVersion: string,
    generation: string,
    entry: JwksCacheEntry,
    publication?: JwksCachePublication,
  ): Promise<boolean>;
  deleteJwks(organizationId: string, configVersion: string): Promise<void>;
  tryAcquireRefresh(organizationId: string): Promise<JwksRefreshLock>;
}

export const JWKS_CACHE = Symbol('JWKS_CACHE');
