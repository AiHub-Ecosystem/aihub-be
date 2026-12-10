import { getMetrics } from '@/common/observability/metrics/metrics';
import {
  type ApiKeyRecord,
  type ApiKeyRepositoryPort,
  type AuthFailureCounterPort,
  apiKeyCacheKey,
} from '@/modules/identity/api-keys/application/authentication/api-key-authenticator.port';
import {
  API_KEY_CACHE_FENCED_SET_SCRIPT,
  API_KEY_CACHE_INVALIDATE_SCRIPT,
} from '@/modules/identity/shared/infrastructure/api-key-cache/api-key-cache-fence';
import { ApiKeyRedisCache } from '@/modules/identity/shared/infrastructure/api-key-cache/api-key-redis-cache';
import { signIdentityCacheEntry } from '@/modules/identity/shared/infrastructure/identity-cache-envelope';
import { FakeIdentityRedis } from '@/modules/identity/testing/api-key-cache-fence.spec-support';

export const TEST_HMAC_KEY = Buffer.alloc(32, 0x3c);

export const RECORD: ApiKeyRecord = {
  organizationId: 'org_clock',
  apiKeyId: 'ak_clock',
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

export const HASH = 'a'.repeat(64);
export const HASH_2 = 'b'.repeat(64);

export const OPEN_FAILURE_COUNTER: AuthFailureCounterPort = {
  get: () => Promise.resolve(0),
  recordFailure: () => Promise.resolve(1),
  consumeSandboxKeyLookup: () => Promise.resolve(true),
  consumeUncachedLookup: () => Promise.resolve({ allowed: true }),
};

export function createFakeRedis(): FakeIdentityRedis {
  return new FakeIdentityRedis({
    invalidateScript: API_KEY_CACHE_INVALIDATE_SCRIPT,
    fencedSetScript: API_KEY_CACHE_FENCED_SET_SCRIPT,
  });
}

export interface ControlledInstance {
  readonly cache: ApiKeyRedisCache;
  wallNow(): number;
  advanceWall(ms: number): void;
  advanceElapsed(ms: number): void;
}

/**
 * One process's cache with independently controlled wall and elapsed clocks.
 * The fake Redis keeps its own real-time expiry, standing in for the Redis
 * server clock that every process shares. Omitting `redis` leaves the local
 * tier alone.
 */
export function makeInstance(
  redis: FakeIdentityRedis | undefined,
  wallOffsetMs = 0,
): ControlledInstance {
  let wall = Date.now() + wallOffsetMs;
  let elapsed = 1_000_000;
  const cache = new ApiKeyRedisCache(redis, TEST_HMAC_KEY, {
    wallNow: () => wall,
    elapsedNow: () => elapsed,
  });
  return {
    cache,
    wallNow: () => wall,
    advanceWall: (ms) => {
      wall += ms;
    },
    advanceElapsed: (ms) => {
      elapsed += ms;
    },
  };
}

export async function metricValue(sample: string): Promise<number> {
  const line = (await getMetrics())
    .split('\n')
    .find((candidate) => candidate.startsWith(`${sample} `));
  return Number(line?.split(' ').at(-1) ?? 0);
}

export const skewSample = (outcome: 'wall_ahead' | 'wall_behind') =>
  `aihub_api_key_cache_temporal_skew_total{outcome="${outcome}"}`;
export const FILL_REFUSED =
  'aihub_api_key_cache_fence_refusals_total{outcome="fill_refused"}';

export async function skewCounts(): Promise<{ ahead: number; behind: number }> {
  return {
    ahead: await metricValue(skewSample('wall_ahead')),
    behind: await metricValue(skewSample('wall_behind')),
  };
}

/** Writes a signed record the way an earlier writer would, with a chosen deadline. */
export function seedRecord(
  redis: FakeIdentityRedis,
  hash: string,
  freshUntil: number,
  options: { readonly withExpiry?: boolean } = {},
): string {
  const key = apiKeyCacheKey(hash);
  redis.values.set(
    key,
    signIdentityCacheEntry(TEST_HMAC_KEY, 'api_key', key, {
      type: 'record',
      freshUntil,
      record: RECORD,
    }),
  );
  if (options.withExpiry !== false) {
    redis.expiresAt.set(key, Date.now() + 60_000);
  }
  return key;
}

afterEach(() => {
  jest.restoreAllMocks();
});

/** Durable key state whose first lookup can step the wall clock mid-flight. */
export class SteppingRepository implements ApiKeyRepositoryPort {
  calls = 0;
  durable: ApiKeyRecord | null = RECORD;

  constructor(private readonly duringFirstLookup: () => void = () => {}) {}

  findByHash(): Promise<ApiKeyRecord | null> {
    this.calls += 1;
    if (this.calls === 1) this.duringFirstLookup();
    return Promise.resolve(this.durable);
  }

  touchLastUsed(): Promise<void> {
    return Promise.resolve();
  }
}
