import { getMetrics } from '@/common/observability/metrics/metrics';
import { ApiKeyAuthenticator } from '@/modules/identity/api-keys/application/authentication/api-key-authenticator';
import type {
  ApiKeyRecord,
  ApiKeyRepositoryPort,
  AuthFailureCounterPort,
} from '@/modules/identity/api-keys/application/authentication/api-key-authenticator.port';
import { hashApiKey } from '@/modules/identity/api-keys/application/organization-api-key-generator';
import { RedisIdentityStore } from '@/modules/identity/shared/infrastructure/redis/redis-identity.store';
import { FakeIdentityRedis } from '@/modules/identity/testing/api-key-cache-fence.spec-support';
import {
  API_KEY_CACHE_FENCED_SET_SCRIPT,
  API_KEY_CACHE_INVALIDATE_SCRIPT,
} from './api-key-cache-fence';

const TEST_HMAC_KEY = Buffer.alloc(32, 0x5a);
const RAW_KEY = `aihub_sk_${'R'.repeat(43)}`;
const CREDENTIAL = {
  value: RAW_KEY,
  environment: 'production' as const,
  clientIp: '203.0.113.7',
};

const ACTIVE: ApiKeyRecord = {
  organizationId: 'org_revoked',
  apiKeyId: 'ak_revoked',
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

/** Durable key state whose first lookup can be held mid-flight. */
class HeldRepository implements ApiKeyRepositoryPort {
  calls = 0;
  durable: ApiKeyRecord | null = ACTIVE;
  private release: (() => void) | undefined;
  readonly firstLookupStarted: Promise<void>;
  private markStarted!: () => void;

  constructor() {
    this.firstLookupStarted = new Promise((resolve) => {
      this.markStarted = resolve;
    });
  }

  findByHash(): Promise<ApiKeyRecord | null> {
    this.calls += 1;
    if (this.calls > 1) return Promise.resolve(this.durable);
    const snapshot = this.durable;
    this.markStarted();
    return new Promise((resolve) => {
      this.release = () => resolve(snapshot);
    });
  }

  releaseFirstLookup(): void {
    this.release?.();
  }

  touchLastUsed(): Promise<void> {
    return Promise.resolve();
  }
}

const OPEN_FAILURE_COUNTER: AuthFailureCounterPort = {
  get: () => Promise.resolve(0),
  recordFailure: () => Promise.resolve(1),
  consumeSandboxKeyLookup: () => Promise.resolve(true),
  consumeUncachedLookup: () => Promise.resolve({ allowed: true }),
};

async function metricValue(sample: string): Promise<number> {
  const line = (await getMetrics())
    .split('\n')
    .find((candidate) => candidate.startsWith(`${sample} `));
  return Number(line?.split(' ').at(-1) ?? 0);
}

const FILL_REFUSED =
  'aihub_api_key_cache_fence_refusals_total{outcome="fill_refused"}';
const LIVE_TOMBSTONE_EVICTIONS =
  'aihub_api_key_cache_local_tombstone_evictions_total';

describe('API-key revocation fence across local tombstone eviction', () => {
  it('refuses a revoked key whose pre-revocation lookup completes after its local tombstone was evicted during a Redis outage', async () => {
    const refusedBefore = await metricValue(FILL_REFUSED);
    const evictionsBefore = await metricValue(LIVE_TOMBSTONE_EVICTIONS);
    const redis = new FakeIdentityRedis({
      invalidateScript: API_KEY_CACHE_INVALIDATE_SCRIPT,
      fencedSetScript: API_KEY_CACHE_FENCED_SET_SCRIPT,
    });
    redis.failReads = true;
    redis.failWrites = true;
    redis.failDeletes = true;
    const store = new RedisIdentityStore('', redis, TEST_HMAC_KEY);
    const repository = new HeldRepository();
    const authenticator = new ApiKeyAuthenticator(
      repository,
      store,
      OPEN_FAILURE_COUNTER,
    );

    const preRevocation = authenticator.authenticate(CREDENTIAL);
    await repository.firstLookupStarted;

    repository.durable = null;
    await store.delete(hashApiKey(RAW_KEY));
    for (let i = 0; i < 1_024; i += 1) {
      await store.delete(String(i).padStart(64, 'f'));
    }

    repository.releaseFirstLookup();
    // ADR-0226 accepts this one coalesced in-flight admission.
    await expect(preRevocation).resolves.toMatchObject({
      apiKeyId: ACTIVE.apiKeyId,
    });

    await expect(authenticator.authenticate(CREDENTIAL)).rejects.toMatchObject({
      code: 'UNAUTHORIZED',
    });
    expect(repository.calls).toBe(2);
    expect(await metricValue(FILL_REFUSED)).toBe(refusedBefore + 1);
    expect(await metricValue(LIVE_TOMBSTONE_EVICTIONS)).toBe(
      evictionsBefore + 1,
    );
  });
});
