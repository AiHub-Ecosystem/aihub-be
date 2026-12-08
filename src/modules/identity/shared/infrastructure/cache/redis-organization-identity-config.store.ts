import { isRecord } from '@/common/is-record';
import { recordRedisUnavailable } from '@/common/observability/metrics/redis-unavailable-metric';
import { parsePublicJsonWebKeySet } from '@/modules/identity/organization-identity-configuration/domain/organization-identity-config';
import {
  signIdentityCacheEntry,
  verifyIdentityCacheEntry,
} from '@/modules/identity/shared/infrastructure/identity-cache-envelope';
import { recordIdentityCacheIntegrityRejection } from '@/modules/identity/shared/infrastructure/identity-cache-integrity-metric';
import type { RedisIdentityClient } from '@/modules/identity/shared/infrastructure/redis/redis-identity-client';
import type {
  JwksCacheEntry,
  JwksCachePort,
  JwksCacheSnapshot,
  JwksRefreshLock,
} from '@/modules/identity/user-assertions/application/jwks-cache.port';
import { putBounded } from './local-cache-policy';

function jwksKey(
  organizationId: string,
  configVersion: string,
  generation: string,
): string {
  return `aihub:v1:jwks:${organizationId}:${configVersion}:${generation}`;
}

function jwksGenerationKey(organizationId: string): string {
  return `aihub:v1:jwks-generation:${organizationId}`;
}

function jwksRefreshKey(organizationId: string): string {
  return `aihub:v1:jwks-refresh:${organizationId}`;
}

const MAX_LOCAL_JWKS_ENTRIES = 128;

interface LocalJwksEntry {
  readonly generation: string;
  readonly entry: JwksCacheEntry;
  readonly expiresAt: number;
  // A keyset this process fetched but could not write; it outranks Redis (#2111).
  readonly unpersisted: boolean;
}

function localJwksKey(organizationId: string, configVersion: string): string {
  return JSON.stringify([organizationId, configVersion]);
}

function parseJwksCacheEntry(value: unknown): JwksCacheEntry | undefined {
  if (!isRecord(value)) return undefined;
  const jwks = parsePublicJsonWebKeySet(value['jwks']);
  const freshUntil = value['freshUntil'];
  const staleUntil = value['staleUntil'];
  if (
    jwks === undefined ||
    typeof freshUntil !== 'number' ||
    !Number.isSafeInteger(freshUntil) ||
    typeof staleUntil !== 'number' ||
    !Number.isSafeInteger(staleUntil) ||
    staleUntil <= freshUntil
  ) {
    return undefined;
  }

  return { jwks, freshUntil, staleUntil };
}

/**
 * Redis and bounded L1 cache for one Organization's published JWKS, with a
 * per-Organization refresh lock. Its own class keeps the JWKS cache policy
 * separate from API-key caching and assertion-replay state (#1547).
 */
export class RedisOrganizationIdentityConfigStore implements JwksCachePort {
  private readonly localJwks = new Map<string, LocalJwksEntry>();

  constructor(
    private readonly client: RedisIdentityClient | undefined,
    private readonly hmacKey: Buffer | undefined,
  ) {}

  async getJwks(
    organizationId: string,
    configVersion: string,
  ): Promise<JwksCacheSnapshot> {
    if (this.client === undefined) {
      return this.localJwksOrEmpty(organizationId, configVersion);
    }

    try {
      const currentGeneration = await this.client.get(
        jwksGenerationKey(organizationId),
      );
      const generation = currentGeneration ?? '0';
      const unpersisted = this.readLocalJwks(
        organizationId,
        configVersion,
        generation,
        true,
      );
      if (unpersisted !== undefined) return unpersisted;
      const hmacKey = this.hmacKey;
      if (hmacKey === undefined) {
        // Generation is invalidation metadata, not an unsigned cached entry.
        return this.localJwksOrEmpty(organizationId, configVersion, generation);
      }

      const cacheKey = jwksKey(organizationId, configVersion, generation);
      const serialized = await this.client.get(cacheKey);
      if (serialized === null) {
        return this.localJwksOrEmpty(organizationId, configVersion, generation);
      }

      const verification = verifyIdentityCacheEntry({
        key: hmacKey,
        kind: 'jwks',
        redisKey: cacheKey,
        serialized,
      });
      if (!verification.authenticated) {
        recordIdentityCacheIntegrityRejection('jwks');
        await this.client.del(cacheKey);
        return this.localJwksOrEmpty(organizationId, configVersion, generation);
      }
      const entry = parseJwksCacheEntry(verification.data);
      if (entry === undefined) {
        await this.client.del(cacheKey);
        return this.localJwksOrEmpty(organizationId, configVersion, generation);
      }
      const lookupStartedAt = performance.now();
      const remainingMs = Math.min(
        await this.client.pttl(cacheKey),
        entry.staleUntil - Date.now(),
      );
      if (remainingMs <= 0) {
        await this.client.del(cacheKey);
        return this.localJwksOrEmpty(organizationId, configVersion, generation);
      }
      this.rememberJwks(
        organizationId,
        configVersion,
        generation,
        entry,
        false,
        lookupStartedAt + remainingMs,
      );
      return { generation, entry };
    } catch {
      recordRedisUnavailable('jwks_cache');
      return this.localJwksOrEmpty(organizationId, configVersion);
    }
  }

  async setJwks(
    organizationId: string,
    configVersion: string,
    generation: string,
    entry: JwksCacheEntry,
  ): Promise<void> {
    // ponytail: until it expires or a write lands, a newer keyset a peer wrote
    // to Redis stays hidden here, and eviction from the bounded map loses this
    // one; carry a fetch time in the entry if that bites (#2111).
    this.rememberJwks(organizationId, configVersion, generation, entry, true);
    const hmacKey = this.hmacKey;
    if (
      this.client === undefined ||
      hmacKey === undefined ||
      entry.staleUntil <= Date.now()
    ) {
      return;
    }

    const ttlSeconds = Math.max(
      1,
      Math.ceil((entry.staleUntil - Date.now()) / 1_000),
    );
    const cacheKey = jwksKey(organizationId, configVersion, generation);
    try {
      await this.client.set(
        cacheKey,
        signIdentityCacheEntry(hmacKey, 'jwks', cacheKey, entry),
        'EX',
        ttlSeconds,
      );
      this.rememberJwks(
        organizationId,
        configVersion,
        generation,
        entry,
        false,
      );
    } catch {
      recordRedisUnavailable('jwks_cache');
    }
  }

  async deleteJwks(
    organizationId: string,
    configVersion: string,
  ): Promise<void> {
    this.localJwks.delete(localJwksKey(organizationId, configVersion));
    if (this.client === undefined) {
      return;
    }

    const generationKey = jwksGenerationKey(organizationId);
    const generation = (await this.client.get(generationKey)) ?? '0';
    await this.client.incr(generationKey);
    await this.client.del(jwksKey(organizationId, configVersion, generation));
  }

  async tryAcquireRefresh(organizationId: string): Promise<JwksRefreshLock> {
    if (this.client === undefined || this.hmacKey === undefined) {
      return { acquired: false, available: false };
    }

    try {
      const result = await this.client.set(
        jwksRefreshKey(organizationId),
        '1',
        'EX',
        300,
        'NX',
      );
      return { acquired: result === 'OK', available: true };
    } catch {
      recordRedisUnavailable('jwks_cache');
      return { acquired: false, available: false };
    }
  }

  private rememberJwks(
    organizationId: string,
    configVersion: string,
    generation: string,
    entry: JwksCacheEntry,
    unpersisted: boolean,
    expiresAt = performance.now() + Math.max(0, entry.staleUntil - Date.now()),
  ): void {
    if (entry.staleUntil <= Date.now() || expiresAt <= performance.now())
      return;
    putBounded(
      this.localJwks,
      localJwksKey(organizationId, configVersion),
      { generation, entry, expiresAt, unpersisted },
      MAX_LOCAL_JWKS_ENTRIES,
    );
  }

  private localJwksOrEmpty(
    organizationId: string,
    configVersion: string,
    generation?: string,
  ): JwksCacheSnapshot {
    return (
      this.readLocalJwks(organizationId, configVersion, generation) ?? {
        generation: generation ?? '0',
      }
    );
  }

  private readLocalJwks(
    organizationId: string,
    configVersion: string,
    generation?: string,
    unpersistedOnly = false,
  ): JwksCacheSnapshot | undefined {
    const key = localJwksKey(organizationId, configVersion);
    const cached = this.localJwks.get(key);
    if (cached === undefined) return undefined;
    if (
      cached.expiresAt <= performance.now() ||
      cached.entry.staleUntil <= Date.now()
    ) {
      this.localJwks.delete(key);
      return undefined;
    }
    if (generation !== undefined && cached.generation !== generation) {
      this.localJwks.delete(key);
      return undefined;
    }
    if (unpersistedOnly && !cached.unpersisted) return undefined;
    return { generation: cached.generation, entry: cached.entry };
  }
}
