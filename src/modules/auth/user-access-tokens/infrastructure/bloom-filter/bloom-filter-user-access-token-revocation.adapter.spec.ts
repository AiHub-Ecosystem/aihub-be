import { Logger } from '@nestjs/common';
import {
  BloomRevocationHarness,
  FakeRedisClient,
  RecordingRevocationAdapter,
} from '../../../../../../test/support/auth/bloom-filter-user-access-token-revocation.adapter.spec-support';
import { BloomFilterUserAccessTokenRevocationAdapter } from './bloom-filter-user-access-token-revocation.adapter';
import { InProcessBloomFilter } from './in-process-bloom-filter';

describe('BloomFilterUserAccessTokenRevocationAdapter', () => {
  const harness = new BloomRevocationHarness();

  beforeEach(() => harness.init());

  afterEach(() => harness.close());
  it('checks the authoritative store for a token missing from a seeded filter', async () => {
    const isRevoked = await harness.adapter.isRevoked({
      issuer: 'aihub_test',
      jti: 'valid_active_jti_123',
      now: new Date(),
    });

    expect(isRevoked).toBe(false);
    expect(harness.underlying.isRevokedCalls).toHaveLength(1);
  });

  it('does not seed before application bootstrap or while the store is unready', async () => {
    const startupStore = new RecordingRevocationAdapter();
    startupStore.listActiveRevocations = jest.fn(async () => [
      { issuer: 'aihub_test', jti: 'seed_after_pool_ready' },
    ]);
    let releaseReadiness: (() => void) | undefined;
    const readiness = new Promise<void>((resolve) => {
      releaseReadiness = () => resolve();
    });
    const checkStoreReady = jest.fn(() => readiness);
    const startupAdapter = new BloomFilterUserAccessTokenRevocationAdapter({
      underlying: startupStore,
      checkStoreReady,
    });

    try {
      expect(checkStoreReady).not.toHaveBeenCalled();
      expect(startupAdapter.isSeeded).toBe(false);
      startupAdapter.onApplicationBootstrap();
      await Promise.resolve();
      expect(checkStoreReady).toHaveBeenCalledWith(750);
      expect(startupAdapter.isSeeded).toBe(false);
      releaseReadiness?.();
      await startupAdapter.init();
      expect(startupAdapter.isSeeded).toBe(true);
    } finally {
      releaseReadiness?.();
      await startupAdapter.close();
    }
  });

  it('waits through transient pool readiness failures without logging an error', async () => {
    jest.useFakeTimers();
    let readinessChecks = 0;
    const checkStoreReady = jest.fn(async (_timeoutMs: number) => {
      readinessChecks += 1;
      if (readinessChecks === 1) {
        throw Object.assign(new Error('pool is still starting'), {
          code: 'ECONNREFUSED',
        });
      }
    });
    const logError = jest
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);
    const startupAdapter = new BloomFilterUserAccessTokenRevocationAdapter({
      underlying: new RecordingRevocationAdapter(),
      checkStoreReady,
    });

    try {
      startupAdapter.onApplicationBootstrap();
      await jest.advanceTimersByTimeAsync(1_999);
      expect(checkStoreReady).toHaveBeenCalledTimes(1);
      expect(startupAdapter.isSeeded).toBe(false);
      await jest.advanceTimersByTimeAsync(1);
      await startupAdapter.init();

      expect(checkStoreReady).toHaveBeenCalledTimes(2);
      expect(startupAdapter.isSeeded).toBe(true);
      expect(logError).not.toHaveBeenCalled();
    } finally {
      await startupAdapter.close();
      logError.mockRestore();
      jest.useRealTimers();
    }
  });

  it('revokes token, updates local filter, and publishes to Redis Pub/Sub', async () => {
    const input = {
      issuer: 'aihub_test',
      jti: 'revoked_jti_456',
      effectiveExpiresAt: new Date(Date.now() + 3600_000),
    };

    await harness.adapter.revoke(input);

    expect(harness.underlying.revokeCalls).toEqual([input]);
    expect(harness.mockPublisher.published).toEqual([
      {
        channel: 'aihub:auth:token-revocations',
        message: JSON.stringify({
          issuer: input.issuer,
          jti: input.jti,
          effectiveExpiresAt: input.effectiveExpiresAt.toISOString(),
        }),
      },
    ]);

    // Filter now contains the token, so isRevoked queries underlying and finds it revoked
    const isRevoked = await harness.adapter.isRevoked({
      issuer: input.issuer,
      jti: input.jti,
      now: new Date(),
    });

    expect(isRevoked).toBe(true);
    expect(harness.underlying.isRevokedCalls).toHaveLength(1);
  });

  it('falls back to underlying store on false positive and returns false if not actually revoked', async () => {
    // Manually add key to filter to simulate a false positive
    harness.bloomFilter.add(JSON.stringify(['aihub_test', 'fp_jti_789']));

    // Key is in bloom filter, but not in harness.underlying.revokedSet
    const isRevoked = await harness.adapter.isRevoked({
      issuer: 'aihub_test',
      jti: 'fp_jti_789',
      now: new Date(),
    });

    expect(isRevoked).toBe(false);
    expect(harness.underlying.isRevokedCalls).toHaveLength(1);
  });

  it('receives revocation broadcast from another instance and adds to local filter', async () => {
    const remoteRevocation = {
      issuer: 'aihub_test',
      jti: 'remote_jti_999',
      effectiveExpiresAt: new Date().toISOString(),
    };

    // Mark as revoked in underlying storage
    harness.underlying.revokedSet.add(
      JSON.stringify([remoteRevocation.issuer, remoteRevocation.jti]),
    );

    harness.mockSubscriber.emitMessage(
      'aihub:auth:token-revocations',
      JSON.stringify(remoteRevocation),
    );

    const isRevoked = await harness.adapter.isRevoked({
      issuer: remoteRevocation.issuer,
      jti: remoteRevocation.jti,
      now: new Date(),
    });

    expect(isRevoked).toBe(true);
    expect(harness.underlying.isRevokedCalls).toHaveLength(1);
  });

  it('rejects a committed revocation on a healthy peer when its broadcast is lost', async () => {
    const peerSubscriber = new FakeRedisClient();
    const peer = new BloomFilterUserAccessTokenRevocationAdapter({
      underlying: harness.underlying,
      bloomFilter: new InProcessBloomFilter(),
      redisSubscriber: peerSubscriber,
    });
    await peer.init();
    expect(peer.isSubscribed).toBe(true);

    harness.mockPublisher.publishError = new Error('Redis connection lost');

    const input = {
      issuer: 'aihub_test',
      jti: 'revoked_offline_jti',
      effectiveExpiresAt: new Date(Date.now() + 3600_000),
    };

    await expect(harness.adapter.revoke(input)).resolves.toBeUndefined();
    expect(harness.underlying.revokeCalls).toEqual([input]);

    expect(
      await peer.isRevoked({
        issuer: input.issuer,
        jti: input.jti,
        now: new Date(),
      }),
    ).toBe(true);
    expect(harness.underlying.isRevokedCalls).toHaveLength(1);
    await peer.close();
  });

  it('rejects a revocation committed after the startup snapshot but before subscription is ready', async () => {
    const snapshotStore = new RecordingRevocationAdapter();
    let finishSnapshot: (
      records: readonly { readonly issuer: string; readonly jti: string }[],
    ) => void = () => undefined;
    const snapshot = new Promise<
      readonly { readonly issuer: string; readonly jti: string }[]
    >((resolve) => {
      finishSnapshot = resolve;
    });
    const listSnapshot = jest.fn(() => snapshot);
    snapshotStore.listActiveRevocations = listSnapshot;
    const subscriber = new FakeRedisClient();
    let finishSubscription: () => void = () => undefined;
    subscriber.subscribeGate = new Promise<void>((resolve) => {
      finishSubscription = resolve;
    });
    const startingFilter = new InProcessBloomFilter();
    const startingInstance = new BloomFilterUserAccessTokenRevocationAdapter({
      underlying: snapshotStore,
      bloomFilter: startingFilter,
      redisSubscriber: subscriber,
    });
    const initialization = startingInstance.init();
    expect(listSnapshot).toHaveBeenCalledTimes(1);
    const token = {
      issuer: 'aihub_test',
      jti: 'committed_during_startup',
      effectiveExpiresAt: new Date(Date.now() + 3600_000),
    };

    await snapshotStore.revoke(token);
    expect(startingInstance.isSubscribed).toBe(false);
    finishSnapshot([]);
    finishSubscription();
    await initialization;

    expect(startingInstance.isSeeded).toBe(true);
    expect(startingInstance.isSubscribed).toBe(true);
    expect(startingFilter.has(JSON.stringify([token.issuer, token.jti]))).toBe(
      false,
    );
    expect(
      await startingInstance.isRevoked({
        issuer: token.issuer,
        jti: token.jti,
        now: new Date(),
      }),
    ).toBe(true);
    expect(snapshotStore.isRevokedCalls).toHaveLength(1);
    await startingInstance.close();
  });

  it('checks the authoritative store when a subscriber loses its connection', async () => {
    const peerSubscriber = new FakeRedisClient();
    const peer = new BloomFilterUserAccessTokenRevocationAdapter({
      underlying: harness.underlying,
      bloomFilter: new InProcessBloomFilter(),
      redisSubscriber: peerSubscriber,
    });
    await peer.init();
    peerSubscriber.emitError(new Error('Redis connection gap'));
    expect(peer.isSubscribed).toBe(false);

    const token = {
      issuer: 'aihub_test',
      jti: 'missed_during_connection_gap',
      effectiveExpiresAt: new Date(Date.now() + 3600_000),
    };
    await harness.adapter.revoke(token);

    expect(
      await peer.isRevoked({
        issuer: token.issuer,
        jti: token.jti,
        now: new Date(),
      }),
    ).toBe(true);
    expect(harness.underlying.isRevokedCalls).toHaveLength(1);
    await peer.close();
  });
});
