import { randomUUID } from 'node:crypto';

import { isRecord } from '@/common/is-record';
import { recordRedisUnavailable } from '@/common/observability/metrics/redis-unavailable-metric';
import { parsePublicJsonWebKeySet } from '@/modules/identity/organization-identity-configuration/domain/organization-identity-config';
import {
  signIdentityCacheEntry,
  verifyIdentityCacheEntry,
} from '@/modules/identity/shared/infrastructure/identity-cache-envelope';
import { recordIdentityCacheIntegrityRejection } from '@/modules/identity/shared/infrastructure/identity-cache-integrity-metric';
import type { RedisIdentityClient } from '@/modules/identity/shared/infrastructure/redis/redis-identity-client';
import {
  JWKS_STALE_WINDOW_MS,
  type JwksCacheEntry,
  type JwksCachePort,
  type JwksCachePublication,
  type JwksCacheSnapshot,
  type JwksRefreshLock,
} from '@/modules/identity/user-assertions/application/jwks-cache.port';
import { putBounded } from './local-cache-policy';

/**
 * Publishes a refresh result only while the caller still owns the
 * Organization's refresh lease. A late writer cannot overwrite a newer set.
 */
export const JWKS_CACHE_FENCED_SET_SCRIPT = `
if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end
if (redis.call('GET', KEYS[3]) or '0') ~= ARGV[4] then return 0 end
local time = redis.call('TIME')
local now = tonumber(time[1]) * 1000 + math.floor(tonumber(time[2]) / 1000)
if tonumber(ARGV[3]) <= now then return 0 end
redis.call('SET', KEYS[2], ARGV[2], 'PXAT', ARGV[3])
return 1
`;

const JWKS_REFRESH_LEASE_SECONDS = 300;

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
  readonly freshExpiresAt: number;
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
  private readonly refreshOwners = new Map<
    string,
    {
      token: string;
      until: number;
      wallUntil: number;
      shared: boolean;
    }
  >();
  private readonly generations = new Map<string, string>();
  private invalidationEpoch = 0;
  private wallTime = Date.now();
  private elapsedTime = performance.now();

  // A process clock floor: elapsed time keeps advancing when the wall clock retreats.
  private now(): number {
    const elapsed = performance.now();
    this.wallTime = Math.max(
      Date.now(),
      this.wallTime + elapsed - this.elapsedTime,
    );
    this.elapsedTime = elapsed;
    return this.wallTime;
  }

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
      const startedEpoch = this.invalidationEpoch;
      const currentGeneration = await this.client.get(
        jwksGenerationKey(organizationId),
      );
      if (startedEpoch !== this.invalidationEpoch)
        return this.localJwksOrEmpty(organizationId, configVersion);
      const generation = currentGeneration ?? '0';
      this.observeGeneration(organizationId, generation);
      const readEpoch = this.invalidationEpoch;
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
        JWKS_STALE_WINDOW_MS,
        await this.client.pttl(cacheKey),
        entry.staleUntil - this.now(),
      );
      if (remainingMs <= 0) {
        await this.client.del(cacheKey);
        return this.localJwksOrEmpty(organizationId, configVersion, generation);
      }
      const freshExpiresAt =
        lookupStartedAt +
        Math.min(remainingMs, Math.max(0, entry.freshUntil - this.now()));
      if (readEpoch !== this.invalidationEpoch)
        return this.localJwksOrEmpty(organizationId, configVersion);
      this.rememberJwks(
        organizationId,
        configVersion,
        generation,
        entry,
        false,
        lookupStartedAt + remainingMs,
        freshExpiresAt,
      );
      return this.localJwksOrEmpty(organizationId, configVersion, generation);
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
    publication?: JwksCachePublication,
  ): Promise<boolean> {
    const startedAt = performance.now();
    const remainingMs = Math.min(
      JWKS_STALE_WINDOW_MS,
      entry.staleUntil - this.now(),
      (publication?.staleUntilElapsed ?? Infinity) - startedAt,
    );
    const expiresAt = startedAt + remainingMs;
    const freshExpiresAt = Math.min(
      expiresAt,
      publication?.freshUntilElapsed ?? Infinity,
      startedAt + Math.max(0, entry.freshUntil - this.now()),
    );
    const owner = this.refreshOwners.get(organizationId);
    const epoch = this.invalidationEpoch;
    const allowed = () =>
      epoch === this.invalidationEpoch &&
      expiresAt > performance.now() &&
      (this.generations.get(organizationId) ?? generation) === generation &&
      // Ownership is the local registry for process-local leases and the
      // atomic Lua token check for shared ones; a borrowed holder token is
      // registered at acquire time, so this check still fences a result
      // whose registration an observed invalidation cleared.
      (publication === undefined ||
        this.ownsRefresh(organizationId, publication.ownerToken));
    if (remainingMs <= 0 || !allowed()) {
      return false;
    }

    const remember = (unpersisted: boolean) =>
      this.rememberJwks(
        organizationId,
        configVersion,
        generation,
        entry,
        unpersisted,
        expiresAt,
        freshExpiresAt,
      );
    const forgetLocal = () =>
      this.localJwks.delete(localJwksKey(organizationId, configVersion));
    const hmacKey = this.hmacKey;
    if (
      this.client === undefined ||
      hmacKey === undefined ||
      (publication !== undefined && owner?.shared === false)
    ) {
      remember(true);
      return true;
    }

    const cacheKey = jwksKey(organizationId, configVersion, generation);
    const serialized = signIdentityCacheEntry(hmacKey, 'jwks', cacheKey, entry);
    if (publication === undefined) remember(true);
    try {
      if (publication === undefined) {
        await this.client.set(
          cacheKey,
          serialized,
          'EX',
          Math.max(1, Math.floor(remainingMs / 1_000)),
        );
      } else {
        const result = await this.client.eval(
          JWKS_CACHE_FENCED_SET_SCRIPT,
          3,
          jwksRefreshKey(organizationId),
          cacheKey,
          jwksGenerationKey(organizationId),
          publication.ownerToken,
          serialized,
          Math.floor(entry.staleUntil),
          generation,
        );
        if (result !== 1) {
          return false;
        }
      }
      if (!allowed()) {
        // The pre-write local copy must not survive a fence rejection.
        forgetLocal();
        return false;
      }
      remember(false);
      return true;
    } catch {
      recordRedisUnavailable('jwks_cache');
      if (!allowed()) {
        forgetLocal();
        return false;
      }
      if (publication !== undefined) {
        // A write failure is not a lost lease (#2111). When reads can prove
        // ownership is lost or the generation moved, drop the result; when
        // reads also fail, no invalidation was observed locally, so keep the
        // freshly fetched set process-local until its original deadline.
        try {
          const [token, current] = await this.client.mget(
            jwksRefreshKey(organizationId),
            jwksGenerationKey(organizationId),
          );
          this.observeGeneration(organizationId, current ?? '0');
          if (
            token !== publication.ownerToken ||
            (current ?? '0') !== generation ||
            !allowed()
          ) {
            forgetLocal();
            return false;
          }
        } catch {
          if (!allowed()) {
            forgetLocal();
            return false;
          }
        }
      }
      remember(true);
      return true;
    }
  }

  async deleteJwks(
    organizationId: string,
    configVersion: string,
  ): Promise<void> {
    this.invalidateLocal();
    if (this.client === undefined) return;

    const generationKey = jwksGenerationKey(organizationId);
    const generation = (await this.client.get(generationKey)) ?? '0';
    const next = await this.client.incr(generationKey);
    this.observeGeneration(organizationId, String(next));
    await this.client.del(jwksKey(organizationId, configVersion, generation));
  }

  async tryAcquireRefresh(organizationId: string): Promise<JwksRefreshLock> {
    const ownerToken = randomUUID();
    const until = performance.now() + JWKS_REFRESH_LEASE_SECONDS * 1_000;
    const wallUntil = this.now() + JWKS_REFRESH_LEASE_SECONDS * 1_000;
    let available = false;
    if (this.client !== undefined && this.hmacKey !== undefined) {
      try {
        const result = await this.client.set(
          jwksRefreshKey(organizationId),
          ownerToken,
          'EX',
          JWKS_REFRESH_LEASE_SECONDS,
          'NX',
        );
        if (result !== 'OK') {
          // Surface the holder's token so a cold load with no cached entry
          // can still publish under the live lease; the Lua check remains
          // atomic at publish time, so a rotated lease still fences it out.
          // Registering it locally keeps the invalidation fence meaningful:
          // an observed invalidation clears the registry and fences the
          // borrowed publication too. A holder token this process acquired
          // itself (and still holds) is reacquisition, not peer contention:
          // sequential loads in one process must not lock themselves out.
          const holder = await this.client
            .get(jwksRefreshKey(organizationId))
            .catch(() => null);
          if (holder === null) {
            this.refreshOwners.delete(organizationId);
            return { acquired: false, available: true };
          }
          const previous = this.refreshOwners.get(organizationId);
          if (
            previous?.token === holder &&
            previous.until > performance.now() &&
            previous.wallUntil > this.now()
          ) {
            putBounded(
              this.refreshOwners,
              organizationId,
              previous,
              MAX_LOCAL_JWKS_ENTRIES,
            );
            return { acquired: true, available: true, ownerToken: holder };
          }
          putBounded(
            this.refreshOwners,
            organizationId,
            { token: holder, until, wallUntil, shared: true },
            MAX_LOCAL_JWKS_ENTRIES,
          );
          return { acquired: false, available: true, ownerToken: holder };
        }
        available = true;
      } catch {
        recordRedisUnavailable('jwks_cache');
      }
    }
    // An invalidation observed during the await does not orphan the Redis
    // lease: publication re-checks the observed generation and owner, so a
    // stale-generation result is still fenced at publish time.
    if (until <= performance.now()) return { acquired: false, available: true };
    putBounded(
      this.refreshOwners,
      organizationId,
      { token: ownerToken, until, wallUntil, shared: available },
      MAX_LOCAL_JWKS_ENTRIES,
    );
    return { acquired: true, available, ownerToken };
  }

  private ownsRefresh(organizationId: string, token: string): boolean {
    const owner = this.refreshOwners.get(organizationId);
    return (
      owner?.token === token &&
      owner.until > performance.now() &&
      owner.wallUntil > this.now()
    );
  }

  private invalidateLocal(): void {
    // ponytail: a process-wide fence trades unrelated cache misses for bounded
    // invalidation memory; use per-Organization epochs if retries become material.
    this.invalidationEpoch += 1;
    this.localJwks.clear();
    this.refreshOwners.clear();
  }

  private observeGeneration(organizationId: string, generation: string): void {
    const previous = this.generations.get(organizationId);
    if (previous !== undefined && previous !== generation)
      this.invalidateLocal();
    if (
      putBounded(
        this.generations,
        organizationId,
        generation,
        MAX_LOCAL_JWKS_ENTRIES,
      ) !== undefined
    )
      this.invalidateLocal();
  }

  private rememberJwks(
    organizationId: string,
    configVersion: string,
    generation: string,
    entry: JwksCacheEntry,
    unpersisted: boolean,
    expiresAt = performance.now() +
      Math.min(
        JWKS_STALE_WINDOW_MS,
        Math.max(0, entry.staleUntil - Date.now()),
      ),
    freshExpiresAt = performance.now() +
      Math.min(
        JWKS_STALE_WINDOW_MS,
        Math.max(0, entry.freshUntil - Date.now()),
      ),
  ): void {
    if (entry.staleUntil <= Date.now() || expiresAt <= performance.now())
      return;
    const key = localJwksKey(organizationId, configVersion);
    const existing = this.localJwks.get(key);
    // A retry of the same fetched set keeps the earlier deadline; a genuinely
    // newer fetch (a later staleUntil) gets its own window.
    const earlier = (candidate: number, current: number | undefined) =>
      current === undefined ? candidate : Math.min(candidate, current);
    const sameWindow =
      existing !== undefined &&
      entry.staleUntil === existing.entry.staleUntil &&
      entry.freshUntil === existing.entry.freshUntil &&
      JSON.stringify(entry.jwks) === JSON.stringify(existing.entry.jwks);
    putBounded(
      this.localJwks,
      key,
      {
        generation,
        entry,
        expiresAt: earlier(
          expiresAt,
          sameWindow ? existing.expiresAt : undefined,
        ),
        freshExpiresAt: earlier(
          freshExpiresAt,
          sameWindow ? existing.freshExpiresAt : undefined,
        ),
        unpersisted,
      },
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
    return {
      generation: cached.generation,
      entry: cached.entry,
      freshUntilElapsed: cached.freshExpiresAt,
    };
  }
}
