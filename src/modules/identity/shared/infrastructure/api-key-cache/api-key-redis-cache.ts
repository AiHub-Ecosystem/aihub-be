import {
  type ApiKeyCacheInvalidationSeam,
  recordRedisUnavailable,
} from '@/common/observability/metrics/redis-unavailable-metric';
import {
  API_KEY_CACHE_TOMBSTONE_TTL_SECONDS,
  type ApiKeyCacheFillTicket,
  type ApiKeyCachePort,
  type ApiKeyRecord,
  apiKeyCacheKey,
  apiKeyCacheMissKey,
  apiKeyCacheTombstoneKey,
} from '@/modules/identity/api-keys/application/authentication/api-key-authenticator.port';
import {
  putBounded,
  shortenedTtl,
} from '@/modules/identity/shared/infrastructure/cache/local-cache-policy';
import { signIdentityCacheEntry } from '@/modules/identity/shared/infrastructure/identity-cache-envelope';
import type { RedisIdentityClient } from '@/modules/identity/shared/infrastructure/redis/redis-identity-client';
import {
  invalidateApiKeyCacheInRedis,
  writeFencedApiKeyCacheEntry,
} from './api-key-cache-fence';
import {
  recordApiKeyCacheFenceRefusal,
  recordLiveLocalTombstoneEviction,
} from './api-key-cache-fence-metric';
import {
  type ApiKeyCacheClocks,
  readVerifiedApiKeyMiss,
  readVerifiedApiKeyRecord,
} from './api-key-cache-reader';

const API_KEY_CACHE_POSITIVE_TTL_SECONDS = 60;
const API_KEY_CACHE_NEGATIVE_TTL_SECONDS = 30;
const MAX_LOCAL_API_KEY_ENTRIES = 1_024;

interface LocalApiKeyEntry {
  readonly value: ApiKeyRecord | null;
  readonly expiresAt: number;
}

interface LocalApiKeyTombstone {
  readonly expiresAt: number;
  readonly invalidationSequence: number;
}

/**
 * Bounded L1 + Redis API-key cache tier with 120 s invalidation tombstones
 * fencing stale writes and guarding positive L1 hits. Evicting a live local
 * tombstone raises a lost-fence watermark that refuses every fill which began
 * before that invalidation (ADR-0242).
 *
 * Every process-local deadline is measured on the elapsed clock, so a wall
 * clock step can neither stretch nor shorten an L1 entry (ADR-0247). The wall
 * clock only reaches Redis metadata that other processes and the previous
 * release read.
 */
export class ApiKeyRedisCache implements ApiKeyCachePort {
  private readonly localApiKeys = new Map<string, LocalApiKeyEntry>();
  private readonly localApiKeyTombstones = new Map<
    string,
    LocalApiKeyTombstone
  >();
  private invalidationSequence = 0;
  private lostFenceWatermark = 0;
  private readonly clocks: ApiKeyCacheClocks;

  constructor(
    private readonly client: RedisIdentityClient | undefined,
    private readonly hmacKey: Buffer | undefined,
    clocks: Partial<ApiKeyCacheClocks> = {},
  ) {
    this.clocks = {
      wallNow: clocks.wallNow ?? (() => Date.now()),
      elapsedNow: clocks.elapsedNow ?? (() => performance.now()),
    };
  }

  async get(hashHex: string): Promise<ApiKeyRecord | null | undefined> {
    const local = this.localApiKeys.get(hashHex);
    if (local !== undefined) {
      if (local.expiresAt <= this.clocks.elapsedNow()) {
        this.localApiKeys.delete(hashHex);
      } else if (local.value === null) {
        return null;
      } else {
        return this.confirmActiveLocalHit(hashHex, local.value);
      }
    }

    if (this.hasLocalTombstone(hashHex)) {
      return undefined;
    }
    if (this.client === undefined || this.hmacKey === undefined) {
      return undefined;
    }

    try {
      const cacheKey = apiKeyCacheKey(hashHex);
      const tombstoneKey = apiKeyCacheTombstoneKey(hashHex);
      const [serialized, tombstone] = await this.client.mget(
        cacheKey,
        tombstoneKey,
      );
      if (tombstone !== null && tombstone !== undefined) {
        if (serialized !== null && serialized !== undefined) {
          await this.client.del(cacheKey);
        }
        return undefined;
      }
      if (serialized !== null && serialized !== undefined) {
        const entry = await readVerifiedApiKeyRecord(
          this.client,
          this.hmacKey,
          cacheKey,
          serialized,
          this.clocks,
        );
        if (entry === undefined) return undefined;
        this.rememberApiKey(
          hashHex,
          entry.record,
          this.cappedLease(entry.expiresAt, API_KEY_CACHE_POSITIVE_TTL_SECONDS),
        );
        return entry.record;
      }

      const missKey = apiKeyCacheMissKey(hashHex);
      const serializedMiss = await this.client.get(missKey);
      if (serializedMiss === null) return undefined;
      const missEntry = await readVerifiedApiKeyMiss(
        this.client,
        this.hmacKey,
        missKey,
        serializedMiss,
        this.clocks,
      );
      if (missEntry === undefined) return undefined;
      this.rememberApiKey(
        hashHex,
        null,
        this.cappedLease(
          missEntry.expiresAt,
          API_KEY_CACHE_NEGATIVE_TTL_SECONDS,
        ),
      );
      return null;
    } catch {
      recordRedisUnavailable('api_key_cache');
      return undefined;
    }
  }

  beginPositiveFill(): ApiKeyCacheFillTicket {
    const ttlMs = shortenedTtl(API_KEY_CACHE_POSITIVE_TTL_SECONDS) * 1_000;
    return {
      freshUntil: this.clocks.wallNow() + ttlMs,
      elapsedFreshUntil: this.clocks.elapsedNow() + ttlMs,
      invalidationSequence: this.invalidationSequence,
    };
  }

  async set(
    hashHex: string,
    record: ApiKeyRecord,
    ticket = this.beginPositiveFill(),
  ): Promise<void> {
    const elapsedNow = this.clocks.elapsedNow();
    const { freshUntil } = ticket;
    const remainingMs = freshUntil - this.clocks.wallNow();
    // A legacy ticket carries no elapsed deadline, so it falls back to its
    // wall remainder capped at the maximum TTL.
    const localExpiresAt =
      ticket.elapsedFreshUntil ??
      elapsedNow +
        Math.min(remainingMs, API_KEY_CACHE_POSITIVE_TTL_SECONDS * 1_000);
    if (localExpiresAt <= elapsedNow) return;
    if (
      this.hasLocalTombstone(hashHex) ||
      ticket.invalidationSequence < this.lostFenceWatermark
    ) {
      recordApiKeyCacheFenceRefusal('fill_refused');
      return;
    }

    this.rememberApiKey(hashHex, record, localExpiresAt);
    // Redis still derives its TTL from the wall clock so the previous release
    // reads what this one writes; a spent wall remainder skips only that write.
    if (remainingMs <= 0) return;
    if (this.client === undefined || this.hmacKey === undefined) return;

    const ttlSeconds = Math.ceil(remainingMs / 1_000);
    const cacheKey = apiKeyCacheKey(hashHex);
    const data = {
      type: 'record',
      freshUntil,
      record: {
        ...record,
        expiresAt: record.expiresAt?.toISOString() ?? null,
      },
    };
    const serialized = signIdentityCacheEntry(
      this.hmacKey,
      'api_key',
      cacheKey,
      data,
    );
    try {
      const client = this.client;
      const written = await writeFencedApiKeyCacheEntry(
        async (script, numberOfKeys, ...args) =>
          client.eval(script, numberOfKeys, ...args),
        hashHex,
        serialized,
        ttlSeconds,
      );
      if (!written) {
        this.localApiKeys.delete(hashHex);
        recordApiKeyCacheFenceRefusal('fill_refused');
      }
    } catch {
      recordRedisUnavailable('api_key_cache');
    }
  }

  async setMiss(hashHex: string): Promise<void> {
    if (this.hasLocalTombstone(hashHex)) {
      return Promise.resolve();
    }
    const ttlSeconds = shortenedTtl(API_KEY_CACHE_NEGATIVE_TTL_SECONDS);
    this.rememberApiKey(
      hashHex,
      null,
      this.clocks.elapsedNow() + ttlSeconds * 1_000,
    );
    // Keep misses in bounded L1; Redis eviction could reset the shared admission bucket.
    return Promise.resolve();
  }

  async delete(
    hashHex: string,
    invalidationSeam?: ApiKeyCacheInvalidationSeam,
  ): Promise<void> {
    this.localApiKeys.delete(hashHex);
    this.rememberLocalTombstone(hashHex);
    const client = this.client;
    if (client === undefined) return;

    await invalidateApiKeyCacheInRedis(
      async (script, numberOfKeys, ...args) =>
        client.eval(script, numberOfKeys, ...args),
      [hashHex],
    ).catch(() => {
      recordRedisUnavailable(invalidationSeam ?? 'api_key_cache');
    });
  }

  private async confirmActiveLocalHit(
    hashHex: string,
    record: ApiKeyRecord,
  ): Promise<ApiKeyRecord | undefined> {
    if (this.hasLocalTombstone(hashHex)) {
      this.localApiKeys.delete(hashHex);
      recordApiKeyCacheFenceRefusal('stale_l1_hit_refused');
      return undefined;
    }
    if (this.client === undefined) {
      return record;
    }
    try {
      const tombstone = await this.client.get(apiKeyCacheTombstoneKey(hashHex));
      if (tombstone !== null) {
        this.localApiKeys.delete(hashHex);
        recordApiKeyCacheFenceRefusal('stale_l1_hit_refused');
        return undefined;
      }
      return record;
    } catch {
      recordRedisUnavailable('api_key_cache');
      return record;
    }
  }

  private hasLocalTombstone(hashHex: string): boolean {
    const tombstone = this.localApiKeyTombstones.get(hashHex);
    if (tombstone === undefined) return false;
    if (tombstone.expiresAt > this.clocks.elapsedNow()) return true;
    this.localApiKeyTombstones.delete(hashHex);
    return false;
  }

  private rememberLocalTombstone(hashHex: string): void {
    this.invalidationSequence += 1;
    const evicted = putBounded(
      this.localApiKeyTombstones,
      hashHex,
      {
        expiresAt:
          this.clocks.elapsedNow() +
          API_KEY_CACHE_TOMBSTONE_TTL_SECONDS * 1_000,
        invalidationSequence: this.invalidationSequence,
      },
      MAX_LOCAL_API_KEY_ENTRIES,
    );
    if (evicted === undefined) return;
    const [, oldest] = evicted;
    if (oldest.expiresAt <= this.clocks.elapsedNow()) return;
    // The evicted hash loses its fence: refuse every fill that predates it.
    this.lostFenceWatermark = Math.max(
      this.lostFenceWatermark,
      oldest.invalidationSequence,
    );
    recordLiveLocalTombstoneEviction();
  }

  /**
   * A Redis-derived lease follows PTTL (ADR-0247) but never outlasts the
   * tier's own maximum, so an inflated or extended Redis TTL cannot widen the
   * window a process may keep serving an entry.
   */
  private cappedLease(expiresAt: number, maxTtlSeconds: number): number {
    return Math.min(
      expiresAt,
      this.clocks.elapsedNow() + maxTtlSeconds * 1_000,
    );
  }

  private rememberApiKey(
    hashHex: string,
    value: ApiKeyRecord | null,
    expiresAt: number,
  ): void {
    if (expiresAt <= this.clocks.elapsedNow()) return;
    putBounded(
      this.localApiKeys,
      hashHex,
      { value, expiresAt },
      MAX_LOCAL_API_KEY_ENTRIES,
    );
  }
}
