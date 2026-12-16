import { getMetrics } from '@/common/observability/metrics/metrics';
import {
  INCREMENT_WITH_EXPIRY_SCRIPT,
  INVALID_REDIS_COUNTER_ERROR,
} from '@/common/redis/increment-with-expiry';
import { ApiKeyAuthenticator } from '@/modules/identity/api-keys/application/authentication/api-key-authenticator';
import type { ApiKeyRecord } from '@/modules/identity/api-keys/application/authentication/api-key-authenticator.port';
import {
  API_KEY_CACHE_FENCED_SET_SCRIPT,
  API_KEY_CACHE_INVALIDATE_SCRIPT,
} from '@/modules/identity/shared/infrastructure/api-key-cache/api-key-cache-fence';
import { JWKS_CACHE_FENCED_SET_SCRIPT } from '@/modules/identity/shared/infrastructure/cache/redis-organization-identity-config.store';
import {
  API_KEY_LOOKUP_BUDGET_SCRIPT,
  RedisAuthFailureCounter,
} from '@/modules/identity/shared/infrastructure/redis/redis-auth-failure-counter';
import type { RedisIdentityClient } from '@/modules/identity/shared/infrastructure/redis/redis-identity-client';
import {
  RELEASE_ASSERTION_FAILURE_SCRIPT,
  RESERVE_ASSERTION_FAILURE_SCRIPT,
  RedisIdentityStore,
} from '@/modules/identity/shared/infrastructure/redis/redis-identity.store';
import { FakeIdentityRedis } from '@/modules/identity/testing/api-key-cache-fence.spec-support';

export { FakeLogger } from '../redis/fake-logger.spec-support';

export const record: ApiKeyRecord = {
  organizationId: 'org_acme',
  apiKeyId: 'ak_backend',
  organizationStatus: 'active',
  status: 'active',
  scopes: ['writing.grade'],
  entitlements: ['writing'],
  allowedEnvironments: ['development'],
  expiresAt: null,
  rateLimitRpm: 600,
  maxConcurrent: 20,
  monthlyRequestQuota: null,
  hardStopOnQuota: false,
};

export const TEST_HMAC_KEY = Buffer.alloc(32, 7);

export function createStore(redis: RedisIdentityClient, hmacKey?: Buffer) {
  return new RedisIdentityStore('', redis, hmacKey ?? TEST_HMAC_KEY);
}

export function createKeylessStore(redis: RedisIdentityClient) {
  return new RedisIdentityStore('', redis, undefined);
}

/**
 * What ioredis rejects with when the socket is not writable and the offline
 * queue is off (`createRedisClient`): the command was never written, so it
 * cannot have executed (#2297).
 */
export const COMMAND_NOT_SENT =
  "Stream isn't writeable and enableOfflineQueue options is false";

/** Every command fails, as a refused or dead Redis answers. */
export const DEAD_REDIS: RedisIdentityClient = {
  get: () => Promise.reject(new Error('redis down')),
  mget: () => Promise.reject(new Error('redis down')),
  pttl: () => Promise.reject(new Error('redis down')),
  set: () => Promise.reject(new Error('redis down')),
  del: () => Promise.reject(new Error('redis down')),
  incr: () => Promise.reject(new Error('redis down')),
  eval: () => Promise.reject(new Error(COMMAND_NOT_SENT)),
  expire: () => Promise.reject(new Error('redis down')),
  quit: () => Promise.resolve('OK'),
};

export async function redisUnavailableCount(seam: string): Promise<number> {
  const line = (await getMetrics())
    .split('\n')
    .find((sample) =>
      sample.startsWith(`aihub_redis_unavailable_total{seam="${seam}"} `),
    );
  return Number(line?.split(' ').at(-1) ?? 0);
}

export async function integrityRejectionCount(cacheKind: 'api_key' | 'jwks') {
  const line = (await getMetrics())
    .split('\n')
    .find((sample) =>
      sample.startsWith(
        `aihub_identity_cache_integrity_rejections_total{cache_kind="${cacheKind}"} `,
      ),
    );
  return Number(line?.split(' ').at(-1) ?? 0);
}

export class FakeRedis
  extends FakeIdentityRedis
  implements RedisIdentityClient
{
  clock = Date.now();
  failTtlSetup = false;
  failLookupBudget = false;
  readonly lookupBuckets = new Map<
    string,
    { tokens: number; updatedAt: number }
  >();
  readonly assertionFailureWindows = new Map<string, Map<string, number>>();

  constructor() {
    super({
      invalidateScript: API_KEY_CACHE_INVALIDATE_SCRIPT,
      fencedSetScript: API_KEY_CACHE_FENCED_SET_SCRIPT,
    });
  }

  override eval(
    script: string,
    numberOfKeys: number,
    ...args: readonly (string | number)[]
  ): Promise<number> {
    if (
      script === "return tonumber(redis.call('TIME')[1])" &&
      numberOfKeys === 0
    ) {
      return this.failReads
        ? Promise.reject(new Error('redis down'))
        : Promise.resolve(Math.floor(this.clock / 1_000));
    }
    if (
      numberOfKeys === 1 &&
      script.includes("redis.call('TIME')") &&
      script.includes("'EXAT'")
    ) {
      if (this.failWrites) {
        return Promise.reject(new Error('redis down'));
      }
      const key = String(args[0]);
      const expiresAtSeconds = Number(args[1]);
      const existingExpiry = this.expiresAt.get(key);
      if (existingExpiry !== undefined && existingExpiry <= this.clock) {
        this.values.delete(key);
        this.expiresAt.delete(key);
      }
      if (expiresAtSeconds <= Math.floor(this.clock / 1_000)) {
        return Promise.resolve(0);
      }
      if (this.values.has(key)) return Promise.resolve(0);
      this.values.set(key, '1');
      this.expirations.set(
        key,
        expiresAtSeconds - Math.floor(this.clock / 1_000),
      );
      this.expiresAt.set(key, expiresAtSeconds * 1_000);
      return Promise.resolve(1);
    }
    if (script === API_KEY_LOOKUP_BUDGET_SCRIPT && numberOfKeys === 1) {
      if (this.failLookupBudget) {
        return Promise.reject(new Error(COMMAND_NOT_SENT));
      }
      const key = String(args[0]);
      const capacity = Number(args[1]);
      const refillPerMs = Number(args[2]);
      const previous = this.lookupBuckets.get(key) ?? {
        tokens: capacity,
        updatedAt: this.clock,
      };
      previous.tokens = Math.min(
        capacity,
        previous.tokens +
          Math.max(0, this.clock - previous.updatedAt) * refillPerMs,
      );
      previous.updatedAt = Math.max(this.clock, previous.updatedAt);
      if (previous.tokens >= 1) {
        previous.tokens -= 1;
        this.lookupBuckets.set(key, previous);
        this.expirations.set(key, 120);
        return Promise.resolve(1);
      }
      this.lookupBuckets.set(key, previous);
      this.expirations.set(key, 120);
      return Promise.resolve(-Math.ceil((1 - previous.tokens) / refillPerMs));
    }
    if (script === INCREMENT_WITH_EXPIRY_SCRIPT && numberOfKeys === 1) {
      const key = String(args[0]);
      const ttlSeconds = Number(args[1]);
      if (!this.expirations.has(key)) {
        if (this.failTtlSetup) {
          return Promise.reject(
            new Error('Redis could not set the counter TTL'),
          );
        }
        this.values.set(key, this.values.get(key) ?? '0');
        this.expirations.set(key, ttlSeconds);
      }
      const raw = this.values.get(key) ?? '0';
      if (raw !== '0' && !/^[1-9]\d*$/.test(raw)) {
        return Promise.reject(new Error(INVALID_REDIS_COUNTER_ERROR));
      }
      const parsed = BigInt(raw) + 1n;
      if (parsed > BigInt(Number.MAX_SAFE_INTEGER)) {
        return Promise.reject(new Error(INVALID_REDIS_COUNTER_ERROR));
      }
      const next = Number(parsed);
      this.values.set(key, parsed.toString());
      return Promise.resolve(next);
    }
    if (script === RESERVE_ASSERTION_FAILURE_SCRIPT && numberOfKeys === 1) {
      if (this.failWrites) return Promise.reject(new Error('redis down'));
      const key = String(args[0]);
      const limit = Number(args[1]);
      const windowMs = Number(args[2]);
      const member = String(args[3]);
      const ttlMs = Number(args[4]);
      const window =
        this.assertionFailureWindows.get(key) ?? new Map<string, number>();
      for (const [entry, at] of window) {
        if (at <= this.clock - windowMs) window.delete(entry);
      }
      this.assertionFailureWindows.set(key, window);
      if (window.size >= limit) {
        const oldest = Math.min(...window.values());
        return Promise.resolve(-Math.max(1, oldest + windowMs - this.clock));
      }
      window.set(member, this.clock);
      this.expirations.set(key, Math.ceil(ttlMs / 1_000));
      return Promise.resolve(1);
    }
    if (script === RELEASE_ASSERTION_FAILURE_SCRIPT && numberOfKeys === 1) {
      const window = this.assertionFailureWindows.get(String(args[0]));
      return Promise.resolve(window?.delete(String(args[1])) === true ? 1 : 0);
    }
    if (script === JWKS_CACHE_FENCED_SET_SCRIPT && numberOfKeys === 3) {
      if (this.failWrites) {
        return Promise.reject(new Error('redis down'));
      }
      const lockKey = String(args[0]);
      const cacheKey = String(args[1]);
      const generationKey = String(args[2]);
      const ownerToken = String(args[3]);
      const serialized = String(args[4]);
      const deadline = Number(args[5]);
      const generation = String(args[6]);
      if (
        this.values.get(lockKey) !== ownerToken ||
        (this.values.get(generationKey) ?? '0') !== generation ||
        deadline <= Date.now()
      ) {
        return Promise.resolve(0);
      }
      this.values.set(cacheKey, serialized);
      this.expirations.set(cacheKey, (deadline - Date.now()) / 1_000);
      this.expiresAt.set(cacheKey, deadline);
      return Promise.resolve(1);
    }
    return super.eval(script, numberOfKeys, ...args);
  }
}

export function createAuthHarness(
  counter: RedisAuthFailureCounter,
  cachedRecord?: ApiKeyRecord,
  durableRecord?: ApiKeyRecord,
) {
  const repository = {
    findByHash: jest.fn(async () => durableRecord ?? null),
    touchLastUsed: async () => undefined,
  };
  const cache = {
    get: async () => cachedRecord,
    beginPositiveFill: () => ({
      freshUntil: Date.now() + 60_000,
      invalidationSequence: 0,
    }),
    set: async () => undefined,
    setMiss: async () => undefined,
    delete: async () => undefined,
  };
  return {
    repository,
    authenticator: new ApiKeyAuthenticator(repository, cache, counter),
  };
}
