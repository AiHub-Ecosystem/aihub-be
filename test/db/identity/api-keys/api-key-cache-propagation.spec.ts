import Redis from 'ioredis';

import { numberReply } from '@/common/redis/number-reply';
import { ApiKeyAuthenticator } from '@/modules/identity/api-keys/application/authentication/api-key-authenticator';
import {
  type ApiKeyCacheFillTicket,
  type ApiKeyRecord,
  type ApiKeyRepositoryPort,
  type AuthFailureCounterPort,
  apiKeyCacheKey,
  apiKeyCacheMissKey,
  apiKeyCacheTombstoneKey,
} from '@/modules/identity/api-keys/application/authentication/api-key-authenticator.port';
import { hashApiKey } from '@/modules/identity/api-keys/application/organization-api-key-generator';
import { signIdentityCacheEntry } from '@/modules/identity/shared/infrastructure/identity-cache-envelope';
import type { RedisIdentityClient } from '@/modules/identity/shared/infrastructure/redis/redis-identity-client';
import { RedisIdentityStore } from '@/modules/identity/shared/infrastructure/redis/redis-identity.store';

import { openFlushedSandboxRedis } from '../../shared/fixtures/flushed-sandbox-redis';

const VALID_KEY = `aihub_sk_${'A'.repeat(43)}`;
const HMAC_KEY = Buffer.alloc(32, 75);
const ACTIVE_RECORD: ApiKeyRecord = {
  organizationId: 'org_cache_test',
  apiKeyId: 'ak_cache_test',
  organizationStatus: 'active',
  status: 'active',
  scopes: ['writing.grade'],
  entitlements: ['writing'],
  allowedEnvironments: ['production'],
  expiresAt: null,
  rateLimitRpm: 600,
  maxConcurrent: 20,
  monthlyRequestQuota: null,
  hardStopOnQuota: false,
};

let redis: Redis;
let readerRedis: Redis;

function clientFor(
  client: Redis,
  beforePttl?: (key: string) => Promise<void>,
  options: { readonly failDelete?: boolean; readonly failReads?: boolean } = {},
): RedisIdentityClient {
  return {
    get: (key) =>
      options.failReads === true
        ? Promise.reject(new Error('Redis read unavailable'))
        : client.get(key),
    mget: (...keys) =>
      options.failReads === true
        ? Promise.reject(new Error('Redis read unavailable'))
        : client.mget(...keys),
    pttl: async (key) => {
      await beforePttl?.(key);
      return client.pttl(key);
    },
    set: (key, value, mode, seconds, condition) =>
      condition === undefined
        ? client.set(key, value, mode, seconds)
        : client.set(key, value, mode, seconds, condition),
    del: (...keys) =>
      options.failDelete === true
        ? Promise.reject(new Error('Redis delete unavailable'))
        : client.del(...keys),
    incr: (key) => client.incr(key),
    eval: (script, numberOfKeys, ...args) =>
      options.failDelete === true && script.includes("'DEL'")
        ? Promise.reject(new Error('Redis invalidation unavailable'))
        : client.eval(script, numberOfKeys, ...args).then(numberReply),
    expire: (key, seconds) => client.expire(key, seconds),
    quit: () => client.quit(),
  };
}

function controlledClock(start: number) {
  let wallTime = start;
  let monotonicTime = 0;
  jest.spyOn(Date, 'now').mockImplementation(() => wallTime);
  jest.spyOn(performance, 'now').mockImplementation(() => monotonicTime);

  return {
    now: () => wallTime,
    advance: (milliseconds: number) => {
      wallTime += milliseconds;
      monotonicTime += milliseconds;
    },
  };
}

function failureCounter(): AuthFailureCounterPort {
  return {
    get: async () => 0,
    recordFailure: async () => 1,
    consumeSandboxKeyLookup: async () => true,
    consumeUncachedLookup: async () => ({ allowed: true }),
  };
}

class MutableRepository implements ApiKeyRepositoryPort {
  constructor(public record: ApiKeyRecord | null) {}

  async findByHash(): Promise<ApiKeyRecord | null> {
    return this.record;
  }

  async touchLastUsed(): Promise<void> {}
}

beforeAll(async () => {
  redis = await openFlushedSandboxRedis();
  readerRedis = redis.duplicate({ enableOfflineQueue: true });
  await readerRedis.ping();
});

beforeEach(async () => {
  await redis.flushdb();
});

afterEach(() => {
  jest.restoreAllMocks();
});

afterAll(async () => {
  await readerRedis.quit();
  await redis.quit();
});

describe('API-key cache propagation across Redis-backed instances', () => {
  it('does not refill a purged key from a delayed pre-mutation lookup', async () => {
    const clock = controlledClock(Date.now());
    const hash = hashApiKey(VALID_KEY);
    const storeA = new RedisIdentityStore('', clientFor(redis), HMAC_KEY);
    const storeB = new RedisIdentityStore('', clientFor(readerRedis), HMAC_KEY);
    const repository = new MutableRepository(ACTIVE_RECORD);
    let releaseLookup: ((record: ApiKeyRecord | null) => void) | undefined;
    let signalLookupStarted: (() => void) | undefined;
    const lookupStarted = new Promise<void>((resolve) => {
      signalLookupStarted = resolve;
    });
    let holdLookup = true;
    repository.findByHash = async () => {
      const snapshot = repository.record;
      if (!holdLookup) return snapshot;
      holdLookup = false;
      signalLookupStarted?.();
      return new Promise((resolve) => {
        releaseLookup = resolve;
      }).then(() => snapshot);
    };
    const fillTicketSpy = jest.spyOn(storeA, 'beginPositiveFill');
    const authenticatorA = new ApiKeyAuthenticator(
      repository,
      storeA,
      failureCounter(),
    );
    const authentication = authenticatorA.authenticate({
      value: VALID_KEY,
      environment: 'production',
      clientIp: '198.51.100.10',
    });

    await lookupStarted;
    const originalDeadline = (
      fillTicketSpy.mock.results[0]?.value as ApiKeyCacheFillTicket | undefined
    )?.freshUntil as number;
    repository.record = { ...ACTIVE_RECORD, status: 'revoked' };
    await storeB.delete(hash);
    clock.advance(originalDeadline - clock.now() + 1);
    releaseLookup?.(ACTIVE_RECORD);

    await expect(authentication).resolves.toMatchObject({
      organizationId: ACTIVE_RECORD.organizationId,
    });
    await expect(readerRedis.get(apiKeyCacheKey(hash))).resolves.toBeNull();

    const authenticatorB = new ApiKeyAuthenticator(
      repository,
      storeB,
      failureCounter(),
    );
    await expect(
      authenticatorB.authenticate({
        value: VALID_KEY,
        environment: 'production',
        clientIp: '198.51.100.11',
      }),
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
  });

  it('refuses another process local copy as soon as the purge commits while Redis is reachable', async () => {
    const clock = controlledClock(Date.now());
    const hash = hashApiKey(VALID_KEY);
    const deadline = clock.now() + 30_000;
    const storeA = new RedisIdentityStore('', clientFor(redis), HMAC_KEY);
    const storeB = new RedisIdentityStore('', clientFor(readerRedis), HMAC_KEY);
    await storeA.set(hash, ACTIVE_RECORD, {
      freshUntil: deadline,
      invalidationSequence: 0,
    });

    await expect(storeB.get(hash)).resolves.toEqual(ACTIVE_RECORD);
    await expect(storeA.delete(hash)).resolves.toBeUndefined();
    await expect(readerRedis.get(apiKeyCacheKey(hash))).resolves.toBeNull();
    await expect(readerRedis.get(apiKeyCacheTombstoneKey(hash))).resolves.toBe(
      '1',
    );
    await expect(storeB.get(hash)).resolves.toBeUndefined();
  });

  it.each(['purge_fails', 'redis_down_on_reader'] as const)(
    'keeps another process local copy only through its original deadline when %s',
    async (mode) => {
      const clock = controlledClock(Date.now());
      const hash = hashApiKey(VALID_KEY);
      const deadline = clock.now() + 30_000;
      const failDelete = mode === 'purge_fails';
      const readerOptions = { failReads: false };
      const storeA = new RedisIdentityStore(
        '',
        clientFor(redis, undefined, { failDelete }),
        HMAC_KEY,
      );
      const storeB = new RedisIdentityStore(
        '',
        {
          ...clientFor(readerRedis),
          get: (key) =>
            readerOptions.failReads
              ? Promise.reject(new Error('Redis read unavailable'))
              : readerRedis.get(key),
          mget: (...keys) =>
            readerOptions.failReads
              ? Promise.reject(new Error('Redis read unavailable'))
              : readerRedis.mget(...keys),
        },
        HMAC_KEY,
      );
      await storeA.set(hash, ACTIVE_RECORD, {
        freshUntil: deadline,
        invalidationSequence: 0,
      });

      await expect(storeB.get(hash)).resolves.toEqual(ACTIVE_RECORD);
      await expect(storeA.delete(hash)).resolves.toBeUndefined();
      const sharedEntryAfterPurge = await readerRedis.get(apiKeyCacheKey(hash));
      expect(sharedEntryAfterPurge !== null).toBe(failDelete);

      if (mode === 'redis_down_on_reader') {
        readerOptions.failReads = true;
      }
      await expect(storeB.get(hash)).resolves.toEqual(ACTIVE_RECORD);

      clock.advance(deadline - clock.now() + 1);
      await expect(storeB.get(hash)).resolves.toBeUndefined();
      expect(await readerRedis.get(apiKeyCacheKey(hash))).toBeNull();
    },
  );

  const REPLACEMENT_TTL_SECONDS = 2;
  // ADR-0247: the local lease of an entry read from Redis comes from the PTTL
  // read for its key, never from a persisted wall-clock deadline. The key is
  // replaced between the fetch and that PTTL read, so the replacement's short
  // TTL is what ends the lease, and the replacement is then read afresh.
  it.each(['record', 'legacy miss'] as const)(
    'ends %s hydration at the PTTL read for its key when the key is replaced mid-read',
    async (kind) => {
      const clock = controlledClock(Date.now());
      const hash = hashApiKey(VALID_KEY);
      const key =
        kind === 'record' ? apiKeyCacheKey(hash) : apiKeyCacheMissKey(hash);
      const originalFreshUntil = clock.now() + 1_000;
      let replaced = false;
      const reader = clientFor(readerRedis, async (pttlKey) => {
        if (pttlKey !== key || replaced) return;
        replaced = true;
        if (kind === 'record') {
          const replacement = {
            ...ACTIVE_RECORD,
            status: 'revoked' as const,
          };
          await redis.set(
            key,
            signIdentityCacheEntry(HMAC_KEY, 'api_key', key, {
              type: 'record',
              freshUntil: clock.now() + 60_000,
              record: replacement,
            }),
            'EX',
            REPLACEMENT_TTL_SECONDS,
          );
        } else {
          const positiveKey = apiKeyCacheKey(hash);
          await redis.set(
            key,
            signIdentityCacheEntry(HMAC_KEY, 'api_key', key, {
              type: 'miss',
              freshUntil: clock.now() + 60_000,
            }),
            'EX',
            REPLACEMENT_TTL_SECONDS,
          );
          await redis.set(
            positiveKey,
            signIdentityCacheEntry(HMAC_KEY, 'api_key', positiveKey, {
              type: 'record',
              freshUntil: clock.now() + 60_000,
              record: ACTIVE_RECORD,
            }),
            'EX',
            60,
          );
        }
      });
      const store = new RedisIdentityStore('', reader, HMAC_KEY);

      const initialValue = kind === 'record' ? ACTIVE_RECORD : null;
      if (kind === 'record') {
        await redis.set(
          key,
          signIdentityCacheEntry(HMAC_KEY, 'api_key', key, {
            type: 'record',
            freshUntil: originalFreshUntil,
            record: ACTIVE_RECORD,
          }),
          'EX',
          60,
        );
      } else {
        await redis.set(
          key,
          signIdentityCacheEntry(HMAC_KEY, 'api_key', key, {
            type: 'miss',
            freshUntil: originalFreshUntil,
          }),
          'EX',
          60,
        );
      }
      await expect(store.get(hash)).resolves.toEqual(initialValue);

      clock.advance(REPLACEMENT_TTL_SECONDS * 1_000 + 1);
      await expect(store.get(hash)).resolves.toEqual(
        kind === 'record'
          ? { ...ACTIVE_RECORD, status: 'revoked' }
          : ACTIVE_RECORD,
      );
    },
  );
});
