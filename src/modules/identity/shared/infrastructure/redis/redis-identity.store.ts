import type { ApiKeyCacheInvalidationSeam } from '@/common/observability/metrics/redis-unavailable-metric';
import type {
  ApiKeyCacheFillTicket,
  ApiKeyCachePort,
  ApiKeyRecord,
} from '@/modules/identity/api-keys/application/authentication/api-key-authenticator.port';
import { identityProviderUnavailable } from '@/modules/identity/shared/application/user-identity-errors';
import { ApiKeyRedisCache } from '@/modules/identity/shared/infrastructure/api-key-cache/api-key-redis-cache';
import { RedisOrganizationIdentityConfigStore } from '@/modules/identity/shared/infrastructure/cache/redis-organization-identity-config.store';
import type {
  JwksCacheEntry,
  JwksCachePort,
  JwksCachePublication,
  JwksCacheSnapshot,
  JwksRefreshLock,
} from '@/modules/identity/user-assertions/application/jwks-cache.port';
import type { UserAssertionReplayMarkerPort } from '@/modules/identity/user-assertions/application/user-assertion-replay-marker.port';
import {
  type RedisIdentityClient,
  connectRedisIdentityClient,
} from './redis-identity-client';

// Claim checks and expiry use the same Redis wall clock, with no app-clock gap.
const RESERVE_USER_ASSERTION_SCRIPT = `
local time = redis.call('TIME')
if tonumber(ARGV[1]) <= tonumber(time[1]) then return 0 end
local result = redis.call('SET', KEYS[1], '1', 'NX', 'EXAT', ARGV[1])
if result then return 1 end
return 0
`;

export class RedisIdentityStore
  implements ApiKeyCachePort, JwksCachePort, UserAssertionReplayMarkerPort
{
  private readonly client: RedisIdentityClient | undefined;
  private readonly apiKeyCache: ApiKeyRedisCache;
  private readonly jwksCache: RedisOrganizationIdentityConfigStore;

  constructor(url: string, client?: RedisIdentityClient, hmacKey?: Buffer) {
    this.client = client ?? connectRedisIdentityClient(url);
    this.apiKeyCache = new ApiKeyRedisCache(this.client, hmacKey);
    this.jwksCache = new RedisOrganizationIdentityConfigStore(
      this.client,
      hmacKey,
    );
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

  // ponytail: keeps ApiKeyCachePort on RedisIdentityStore so API-key, JWKS, and
  // assertion-replay share one Redis client in identity.module.ts and the
  // N-1 compatibility probes keep instantiating RedisIdentityStore directly.
  async get(hashHex: string): Promise<ApiKeyRecord | null | undefined> {
    return this.apiKeyCache.get(hashHex);
  }

  beginPositiveFill(): ApiKeyCacheFillTicket {
    return this.apiKeyCache.beginPositiveFill();
  }

  // The ticket stays optional for callers with no earlier lookup to protect:
  // the N-1 compatibility probe calls set(hash, record) on both releases, and
  // the store specs do too. A ticket taken now is fenced by the local and Redis
  // tombstones but can never predate the watermark; lookups must pass theirs.
  async set(
    hashHex: string,
    record: ApiKeyRecord,
    ticket?: ApiKeyCacheFillTicket,
  ): Promise<void> {
    return this.apiKeyCache.set(hashHex, record, ticket);
  }

  async setMiss(hashHex: string): Promise<void> {
    return this.apiKeyCache.setMiss(hashHex);
  }

  async delete(
    hashHex: string,
    invalidationSeam?: ApiKeyCacheInvalidationSeam,
  ): Promise<void> {
    return this.apiKeyCache.delete(hashHex, invalidationSeam);
  }

  async getJwks(
    organizationId: string,
    configVersion: string,
  ): Promise<JwksCacheSnapshot> {
    return this.jwksCache.getJwks(organizationId, configVersion);
  }

  async setJwks(
    organizationId: string,
    configVersion: string,
    generation: string,
    entry: JwksCacheEntry,
    publication?: JwksCachePublication,
  ): Promise<boolean> {
    return this.jwksCache.setJwks(
      organizationId,
      configVersion,
      generation,
      entry,
      publication,
    );
  }

  async deleteJwks(
    organizationId: string,
    configVersion: string,
  ): Promise<void> {
    return this.jwksCache.deleteJwks(organizationId, configVersion);
  }

  async tryAcquireRefresh(organizationId: string): Promise<JwksRefreshLock> {
    return this.jwksCache.tryAcquireRefresh(organizationId);
  }

  async onModuleDestroy(): Promise<void> {
    await this.client?.quit().catch(() => undefined);
  }
}
