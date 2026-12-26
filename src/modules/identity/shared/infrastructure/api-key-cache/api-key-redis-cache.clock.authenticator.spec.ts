import { getMetrics } from '@/common/observability/metrics/metrics';
import { ApiKeyAuthenticator } from '@/modules/identity/api-keys/application/authentication/api-key-authenticator';
import {
  HASH,
  OPEN_FAILURE_COUNTER,
  RECORD,
  SteppingRepository,
  TEST_HMAC_KEY,
  createFakeRedis,
  makeInstance,
} from '../../../../../../test/support/identity/api-key-redis-cache.clock.spec-support';
import { ApiKeyRedisCache } from './api-key-redis-cache';

describe('ApiKeyAuthenticator over the elapsed-bound cache', () => {
  const credentials = {
    value: `aihub_sk_${'C'.repeat(43)}`,
    environment: 'production' as const,
    clientIp: '203.0.113.9',
  };

  it('stops accepting a revoked key at its freshness bound after a backward wall step during the durable lookup, with Redis down', async () => {
    const redis = createFakeRedis();
    const instance = makeInstance(redis);
    const repository = new SteppingRepository(() =>
      instance.advanceWall(-300_000),
    );
    const authenticator = new ApiKeyAuthenticator(
      repository,
      instance.cache,
      OPEN_FAILURE_COUNTER,
    );

    await expect(
      authenticator.authenticate(credentials),
    ).resolves.toMatchObject({ organizationId: RECORD.organizationId });
    redis.failReads = true;
    repository.durable = { ...RECORD, status: 'revoked' };

    // Inside the bound the cached decision is still honoured (ADR-0006).
    instance.advanceElapsed(29_000);
    await expect(
      authenticator.authenticate(credentials),
    ).resolves.toMatchObject({ organizationId: RECORD.organizationId });
    expect(repository.calls).toBe(1);

    // Past the 60 s maximum the revocation must be observed.
    instance.advanceElapsed(32_000);
    await expect(authenticator.authenticate(credentials)).rejects.toMatchObject(
      { code: 'UNAUTHORIZED' },
    );
    expect(repository.calls).toBe(2);
  });

  it('rejects a cached record once its durable expiry passes, even while cache freshness remains', async () => {
    const redis = createFakeRedis();
    let wallMs = Date.now();
    const cache = new ApiKeyRedisCache(redis, TEST_HMAC_KEY, {
      wallNow: () => wallMs,
      elapsedNow: () => 1_000_000,
    });
    const repository = new SteppingRepository();
    repository.durable = { ...RECORD, expiresAt: new Date(wallMs + 10_000) };
    const authenticator = new ApiKeyAuthenticator(
      repository,
      cache,
      OPEN_FAILURE_COUNTER,
      () => new Date(wallMs),
    );

    await expect(
      authenticator.authenticate(credentials),
    ).resolves.toMatchObject({ organizationId: RECORD.organizationId });

    // The durable expiry passes while the cache entry stays fresh: the cached
    // record is refused without another repository lookup.
    wallMs += 11_000;
    await expect(authenticator.authenticate(credentials)).rejects.toMatchObject(
      { code: 'UNAUTHORIZED' },
    );
    expect(repository.calls).toBe(1);

    const metrics = await getMetrics();
    expect(metrics).not.toContain(RECORD.organizationId);
    expect(metrics).not.toContain(HASH);
  });
});
