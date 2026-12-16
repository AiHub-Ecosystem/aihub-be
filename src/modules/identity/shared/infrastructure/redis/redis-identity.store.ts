import { randomUUID } from 'node:crypto';

import { internalError } from '@/common/errors/app-error';
import {
  type ApiKeyCacheInvalidationSeam,
  recordRedisUnavailable,
} from '@/common/observability/metrics/redis-unavailable-metric';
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
import type {
  UserAssertionFailureBudgetDecision,
  UserAssertionFailureBudgetPort,
  UserAssertionFailureBudgetRequest,
} from '@/modules/identity/user-assertions/application/user-assertion-failure-budget.port';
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

const ASSERTION_FAILURE_WINDOW_MS = 60_000;
const ASSERTION_FAILURE_KEY_TTL_MS = 2 * ASSERTION_FAILURE_WINDOW_MS;

/**
 * A sliding 60-second window of outstanding failed verifications. The check
 * and the insert are one script, so concurrent callers cannot both pass the
 * check: the reservations for one key never exceed its limit, in this process
 * or across processes sharing the Redis.
 */
export const RESERVE_ASSERTION_FAILURE_SCRIPT = `
local time = redis.call('TIME')
local now = tonumber(time[1]) * 1000 + math.floor(tonumber(time[2]) / 1000)
local cutoff = now - tonumber(ARGV[2])
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', cutoff)
local limit = tonumber(ARGV[1])
if redis.call('ZCARD', KEYS[1]) >= limit then
  local oldest = redis.call('ZRANGE', KEYS[1], 0, 0, 'WITHSCORES')
  local retry = tonumber(ARGV[2])
  if oldest[2] then retry = tonumber(oldest[2]) + tonumber(ARGV[2]) - now end
  if retry < 1 then retry = 1 end
  return -retry
end
redis.call('ZADD', KEYS[1], now, ARGV[3])
redis.call('PEXPIRE', KEYS[1], ARGV[4])
return 1
`;

/** Removes exactly the reservation it is given; a missing member is a no-op. */
export const RELEASE_ASSERTION_FAILURE_SCRIPT = `
return redis.call('ZREM', KEYS[1], ARGV[1])
`;

export function userAssertionFailureBudgetKey(keyId: string): string {
  return `aihub:v1:assertion-failure:${keyId}`;
}

export class RedisIdentityStore
  implements
    ApiKeyCachePort,
    JwksCachePort,
    UserAssertionReplayMarkerPort,
    UserAssertionFailureBudgetPort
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

  async reserveFailure(
    request: UserAssertionFailureBudgetRequest,
  ): Promise<UserAssertionFailureBudgetDecision> {
    const client = this.client;
    if (client === undefined) {
      throw identityProviderUnavailable();
    }
    if (
      !Number.isSafeInteger(request.limit) ||
      request.limit <= 0 ||
      request.keyId.trim().length === 0
    ) {
      throw internalError('Assertion failure budget input is invalid');
    }

    const key = userAssertionFailureBudgetKey(request.keyId);
    const member = randomUUID();
    let reply: number;
    try {
      reply = await client.eval(
        RESERVE_ASSERTION_FAILURE_SCRIPT,
        1,
        key,
        request.limit,
        ASSERTION_FAILURE_WINDOW_MS,
        member,
        ASSERTION_FAILURE_KEY_TTL_MS,
      );
    } catch (error) {
      recordRedisUnavailable('user_assertion_failure_budget');
      throw identityProviderUnavailable(error);
    }
    if (!Number.isSafeInteger(reply) || reply === 0) {
      recordRedisUnavailable('user_assertion_failure_budget');
      throw identityProviderUnavailable();
    }
    if (reply < 0) {
      return { allowed: false, retryAfterMs: -reply };
    }
    return {
      allowed: true,
      reservation: {
        release: async () => {
          try {
            await client.eval(RELEASE_ASSERTION_FAILURE_SCRIPT, 1, key, member);
          } catch {
            // A held reservation only under-admits until the window expires.
          }
        },
      },
    };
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
