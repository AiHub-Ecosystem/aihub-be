import { apiKeyRecordFromRow } from '@/modules/identity/api-keys/infrastructure/postgres-api-key.repository';

import { isRecord } from '@/common/is-record';
import {
  type ApiKeyCacheInvalidationSeam,
  recordRedisUnavailable,
} from '@/common/observability/metrics/redis-unavailable-metric';
import {
  type ApiKeyCachePort,
  type ApiKeyRecord,
  apiKeyCacheKey,
  apiKeyCacheMissKey,
} from '@/modules/identity/api-keys/application/api-key-authenticator.port';
import { parsePublicJsonWebKeySet } from '@/modules/identity/domain/organization-identity-config';
import type {
  JwksCacheEntry,
  JwksCachePort,
  JwksCacheSnapshot,
  JwksRefreshLock,
} from '@/modules/identity/user-assertions/application/jwks-cache.port';
import type { UserAssertionReplayMarkerPort } from '@/modules/identity/user-assertions/application/user-assertion-replay-marker.port';
import { identityProviderUnavailable } from '@/modules/identity/user-assertions/application/user-identity-errors';
import {
  signIdentityCacheEntry,
  verifyIdentityCacheEntry,
} from './identity-cache-envelope';
import { recordIdentityCacheIntegrityRejection } from './identity-cache-integrity-metric';
import { putBounded, shortenedTtl } from './local-cache-policy';
import {
  type RedisIdentityClient,
  connectRedisIdentityClient,
} from './redis-identity-client';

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

const API_KEY_CACHE_POSITIVE_TTL_SECONDS = 60;
const API_KEY_CACHE_NEGATIVE_TTL_SECONDS = 30;
const MAX_LOCAL_API_KEY_ENTRIES = 1_024;
const MAX_LOCAL_JWKS_ENTRIES = 128;
// Claim checks and expiry use the same Redis wall clock, with no app-clock gap.
const RESERVE_USER_ASSERTION_SCRIPT = `
local time = redis.call('TIME')
if tonumber(ARGV[1]) <= tonumber(time[1]) then return 0 end
local result = redis.call('SET', KEYS[1], '1', 'NX', 'EXAT', ARGV[1])
if result then return 1 end
return 0
`;

interface LocalApiKeyEntry {
  readonly value: ApiKeyRecord | null;
  readonly expiresAt: number;
}

interface LocalJwksEntry {
  readonly generation: string;
  readonly entry: JwksCacheEntry;
  readonly expiresAt: number;
  // A keyset this process fetched but could not write; it outranks Redis (#2111).
  readonly unpersisted: boolean;
}

interface ApiKeyCacheData {
  readonly type: 'record' | 'miss';
  readonly freshUntil: number;
  readonly record?: unknown;
}

function parseApiKeyCacheData(value: unknown): ApiKeyCacheData | undefined {
  if (!isRecord(value)) return undefined;
  if (
    (value['type'] !== 'record' && value['type'] !== 'miss') ||
    typeof value['freshUntil'] !== 'number' ||
    !Number.isSafeInteger(value['freshUntil']) ||
    (value['type'] === 'record' && value['record'] === undefined)
  ) {
    return undefined;
  }
  return {
    type: value['type'],
    freshUntil: value['freshUntil'],
    record: value['record'],
  };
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

export class RedisIdentityStore
  implements ApiKeyCachePort, JwksCachePort, UserAssertionReplayMarkerPort
{
  private readonly client: RedisIdentityClient | undefined;
  private readonly hmacKey: Buffer | undefined;
  private readonly localApiKeys = new Map<string, LocalApiKeyEntry>();
  private readonly localJwks = new Map<string, LocalJwksEntry>();

  constructor(url: string, client?: RedisIdentityClient, hmacKey?: Buffer) {
    this.client = client ?? connectRedisIdentityClient(url);
    this.hmacKey = hmacKey;
  }

  async currentTimeSeconds(): Promise<number> {
    if (this.client === undefined) {
      throw identityProviderUnavailable();
    }

    const now = await this.client.eval(
      "return tonumber(redis.call('TIME')[1])",
      0,
    );
    if (!Number.isSafeInteger(now) || now < 0) {
      throw identityProviderUnavailable();
    }
    return now;
  }

  async reserve(input: {
    readonly organizationId: string;
    readonly environment: 'production' | 'sandbox';
    readonly jti: string;
    readonly expiresAtSeconds: number;
  }): Promise<boolean> {
    if (this.client === undefined) {
      throw identityProviderUnavailable();
    }

    const key = `aihub:v1:user-assertion-replay:${input.organizationId}:${input.environment}:${input.jti}`;
    const result = await this.client.eval(
      RESERVE_USER_ASSERTION_SCRIPT,
      1,
      key,
      input.expiresAtSeconds,
    );
    if (result !== 0 && result !== 1) throw identityProviderUnavailable();
    return result === 1;
  }

  async get(hashHex: string): Promise<ApiKeyRecord | null | undefined> {
    const local = this.localApiKeys.get(hashHex);
    if (local !== undefined) {
      if (local.expiresAt > performance.now()) return local.value;
      this.localApiKeys.delete(hashHex);
    }

    if (this.client === undefined || this.hmacKey === undefined) {
      return undefined;
    }

    try {
      const cacheKey = apiKeyCacheKey(hashHex);
      const serialized = await this.client.get(cacheKey);
      if (serialized !== null) {
        const verification = verifyIdentityCacheEntry({
          key: this.hmacKey as Buffer,
          kind: 'api_key',
          redisKey: cacheKey,
          serialized,
        });
        if (!verification.authenticated) {
          recordIdentityCacheIntegrityRejection('api_key');
          await this.client.del(cacheKey);
          return undefined;
        }
        const data = parseApiKeyCacheData(verification.data);
        if (data === undefined) {
          await this.client.del(cacheKey);
          return undefined;
        }
        const record =
          data['type'] === 'record' && data['freshUntil'] > Date.now()
            ? apiKeyRecordFromRow(data['record'])
            : undefined;
        if (record === undefined) {
          await this.client.del(cacheKey);
          return undefined;
        }
        const lookupStartedAt = performance.now();
        const remainingMs = Math.min(
          await this.client.pttl(cacheKey),
          data['freshUntil'] - Date.now(),
        );
        if (remainingMs <= 0) {
          await this.client.del(cacheKey);
          return undefined;
        }
        this.rememberApiKey(hashHex, record, lookupStartedAt + remainingMs);
        return record;
      }

      const missKey = apiKeyCacheMissKey(hashHex);
      const serializedMiss = await this.client.get(missKey);
      if (serializedMiss === null) return undefined;
      const missVerification = verifyIdentityCacheEntry({
        key: this.hmacKey as Buffer,
        kind: 'api_key',
        redisKey: missKey,
        serialized: serializedMiss,
      });
      if (!missVerification.authenticated) {
        recordIdentityCacheIntegrityRejection('api_key');
        await this.client.del(missKey);
        return undefined;
      }
      const missData = parseApiKeyCacheData(missVerification.data);
      if (missData === undefined) {
        await this.client.del(missKey);
        return undefined;
      }
      if (missData.type !== 'miss' || missData.freshUntil <= Date.now()) {
        await this.client.del(missKey);
        return undefined;
      }
      const lookupStartedAt = performance.now();
      const remainingMs = Math.min(
        await this.client.pttl(missKey),
        missData.freshUntil - Date.now(),
      );
      if (remainingMs <= 0) {
        await this.client.del(missKey);
        return undefined;
      }
      this.rememberApiKey(hashHex, null, lookupStartedAt + remainingMs);
      return null;
    } catch {
      recordRedisUnavailable('api_key_cache');
      return undefined;
    }
  }

  newPositiveFreshUntil(): number {
    return (
      Date.now() + shortenedTtl(API_KEY_CACHE_POSITIVE_TTL_SECONDS) * 1_000
    );
  }

  async set(
    hashHex: string,
    record: ApiKeyRecord,
    freshUntil = this.newPositiveFreshUntil(),
  ): Promise<void> {
    const lifetimeStartedAt = performance.now();
    const remainingMs = freshUntil - Date.now();
    if (remainingMs <= 0) return;
    const ttlSeconds = Math.ceil(remainingMs / 1_000);
    this.rememberApiKey(hashHex, record, lifetimeStartedAt + remainingMs);
    if (this.client === undefined || this.hmacKey === undefined) return;

    const cacheKey = apiKeyCacheKey(hashHex);
    const data = {
      type: 'record',
      freshUntil,
      record: {
        ...record,
        expiresAt: record.expiresAt?.toISOString() ?? null,
      },
    };
    await this.client
      .set(
        cacheKey,
        signIdentityCacheEntry(
          this.hmacKey as Buffer,
          'api_key',
          cacheKey,
          data,
        ),
        'EX',
        ttlSeconds,
      )
      .catch(() => {
        recordRedisUnavailable('api_key_cache');
      });
  }

  setMiss(hashHex: string): Promise<void> {
    const ttlSeconds = shortenedTtl(API_KEY_CACHE_NEGATIVE_TTL_SECONDS);
    this.rememberApiKey(hashHex, null, performance.now() + ttlSeconds * 1_000);
    // Keep misses in bounded L1; Redis eviction could reset the shared admission bucket.
    return Promise.resolve();
  }

  async delete(
    hashHex: string,
    invalidationSeam?: ApiKeyCacheInvalidationSeam,
  ): Promise<void> {
    this.localApiKeys.delete(hashHex);
    if (this.client === undefined) return;

    await this.client
      .del(apiKeyCacheKey(hashHex), apiKeyCacheMissKey(hashHex))
      .catch(() => {
        recordRedisUnavailable(invalidationSeam ?? 'api_key_cache');
        return 0;
      });
  }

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
      if (this.hmacKey === undefined) {
        // Generation is invalidation metadata, not an unsigned cached entry.
        return this.localJwksOrEmpty(organizationId, configVersion, generation);
      }

      const cacheKey = jwksKey(organizationId, configVersion, generation);
      const serialized = await this.client.get(cacheKey);
      if (serialized === null) {
        return this.localJwksOrEmpty(organizationId, configVersion, generation);
      }

      const verification = verifyIdentityCacheEntry({
        key: this.hmacKey as Buffer,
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
    if (
      this.client === undefined ||
      this.hmacKey === undefined ||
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
        signIdentityCacheEntry(this.hmacKey as Buffer, 'jwks', cacheKey, entry),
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

  async onModuleDestroy(): Promise<void> {
    await this.client?.quit().catch(() => undefined);
  }

  private rememberApiKey(
    hashHex: string,
    value: ApiKeyRecord | null,
    expiresAt: number,
  ): void {
    if (expiresAt <= performance.now()) return;
    putBounded(
      this.localApiKeys,
      hashHex,
      { value, expiresAt },
      MAX_LOCAL_API_KEY_ENTRIES,
    );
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
