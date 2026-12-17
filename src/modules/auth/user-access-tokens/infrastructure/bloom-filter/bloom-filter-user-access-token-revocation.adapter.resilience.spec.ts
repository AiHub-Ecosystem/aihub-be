import { Logger } from '@nestjs/common';
import {
  BloomRevocationHarness,
  FakeRedisClient,
  RecordingRevocationAdapter,
} from '../../../../../../test/support/auth/bloom-filter-user-access-token-revocation.adapter.spec-support';
import {
  BloomFilterUserAccessTokenRevocationAdapter,
  REVOCATION_UNSUBSCRIBE_SHUTDOWN_TIMEOUT_MS,
} from './bloom-filter-user-access-token-revocation.adapter';
import { InProcessBloomFilter } from './in-process-bloom-filter';

describe('BloomFilterUserAccessTokenRevocationAdapter', () => {
  const harness = new BloomRevocationHarness();

  beforeEach(() => harness.init());

  afterEach(() => harness.close());
  it('logs bounded synchronization diagnostics without error details', async () => {
    const unsafeDetail = 'Bearer ey.header.payload.signature';
    const logError = jest
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);
    const logWarn = jest
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation(() => undefined);
    const failedStore = new RecordingRevocationAdapter();
    failedStore.listActiveRevocations = jest
      .fn()
      .mockRejectedValue(
        Object.assign(new Error(unsafeDetail), { code: 'ECONNREFUSED' }),
      );
    const subscriber = new FakeRedisClient();
    subscriber.subscribeError = new Error(unsafeDetail);
    const publisher = new FakeRedisClient();
    const diagnosticAdapter = new BloomFilterUserAccessTokenRevocationAdapter({
      underlying: failedStore,
      redisPublisher: publisher,
      redisSubscriber: subscriber,
    });

    try {
      await diagnosticAdapter.init();
      subscriber.emitError(new Error(unsafeDetail));
      publisher.publishError = new Error(unsafeDetail);
      await diagnosticAdapter.revoke({
        issuer: 'aihub_test',
        jti: 'diagnostic_test',
        effectiveExpiresAt: new Date(Date.now() + 3600_000),
      });

      expect(logError.mock.calls).toEqual(
        expect.arrayContaining([
          ['Failed to subscribe to token revocation channel'],
          ['Token revocation Redis subscriber connection error'],
          ['Failed to broadcast token revocation'],
        ]),
      );
      expect(logWarn.mock.calls).toContainEqual([
        'Failed to seed token revocations from underlying store (type=Error code=ECONNREFUSED)',
      ]);
      expect(
        logError.mock.calls.every(
          (args) =>
            args.length === 1 &&
            typeof args[0] === 'string' &&
            args[0].length <= 120,
        ),
      ).toBe(true);
      expect(JSON.stringify(logError.mock.calls)).not.toContain(unsafeDetail);
      expect(JSON.stringify(logWarn.mock.calls)).not.toContain(unsafeDetail);
    } finally {
      await diagnosticAdapter.close();
      logError.mockRestore();
      logWarn.mockRestore();
    }
  });

  it('seeds the filter from underlying store on boot so tokens revoked before restart are rejected', async () => {
    const token = {
      issuer: 'aihub_test',
      jti: 'token_revoked_before_restart',
      effectiveExpiresAt: new Date(Date.now() + 3600_000),
    };
    await harness.adapter.revoke(token);

    // Simulate process restart: create a new adapter instance with an empty filter
    // over the same authoritative store
    const restartedFilter = new InProcessBloomFilter({
      capacity: 10_000,
      falsePositiveRate: 0.00001,
    });
    const restartedAdapter = new BloomFilterUserAccessTokenRevocationAdapter({
      underlying: harness.underlying,
      bloomFilter: restartedFilter,
      redisPublisher: harness.mockPublisher,
      redisSubscriber: harness.mockSubscriber,
    });

    // Before seeding, filter is empty
    expect(restartedFilter.has(JSON.stringify([token.issuer, token.jti]))).toBe(
      false,
    );

    // Boot-time seeding
    await restartedAdapter.init();

    // After seeding, the filter contains the key
    expect(restartedFilter.has(JSON.stringify([token.issuer, token.jti]))).toBe(
      true,
    );

    // A token revoked before restart is rejected after restart
    const isRevoked = await restartedAdapter.isRevoked({
      issuer: token.issuer,
      jti: token.jti,
      now: new Date(),
    });
    expect(isRevoked).toBe(true);

    // A token absent from the filter is still checked against the store.
    const callsBefore = harness.underlying.isRevokedCalls.length;
    const unrevoked = await restartedAdapter.isRevoked({
      issuer: 'aihub_test',
      jti: 'unrevoked_clean_token',
      now: new Date(),
    });
    expect(unrevoked).toBe(false);
    expect(harness.underlying.isRevokedCalls.length).toBe(callsBefore + 1);
    await restartedAdapter.close();
  });

  it('observes subscription failure by logging and alerting, falling back to underlying store to avoid failing open', async () => {
    const brokenSubscriber = new FakeRedisClient();
    brokenSubscriber.subscribeError = new Error('Redis connection refused');

    const degradedAdapter = new BloomFilterUserAccessTokenRevocationAdapter({
      underlying: harness.underlying,
      bloomFilter: new InProcessBloomFilter(),
      redisPublisher: harness.mockPublisher,
      redisSubscriber: brokenSubscriber,
    });

    await degradedAdapter.init();

    expect(degradedAdapter.isSubscribed).toBe(false);

    // It queries the authoritative store even when subscription failed.
    const callsBefore = harness.underlying.isRevokedCalls.length;
    await degradedAdapter.isRevoked({
      issuer: 'aihub_test',
      jti: 'unknown_token_during_degradation',
      now: new Date(),
    });
    expect(harness.underlying.isRevokedCalls.length).toBe(callsBefore + 1);
    await degradedAdapter.close();
  });

  it('rejects a revoked token immediately on issuing instance and on an instance receiving broadcast', async () => {
    const instanceBFilter = new InProcessBloomFilter({
      capacity: 10_000,
      falsePositiveRate: 0.00001,
    });
    const instanceBSubscriber = new FakeRedisClient();
    const instanceB = new BloomFilterUserAccessTokenRevocationAdapter({
      underlying: harness.underlying,
      bloomFilter: instanceBFilter,
      redisSubscriber: instanceBSubscriber,
    });
    await instanceB.init();

    const token = {
      issuer: 'aihub_test',
      jti: 'multi_instance_jti',
      effectiveExpiresAt: new Date(Date.now() + 3600_000),
    };

    // 1. Instance A issues revocation
    await harness.adapter.revoke(token);

    // Instance A rejects it immediately
    expect(
      await harness.adapter.isRevoked({
        issuer: token.issuer,
        jti: token.jti,
        now: new Date(),
      }),
    ).toBe(true);

    // 2. Broadcast simulated from Instance A's publish to Instance B's subscriber
    const published =
      harness.mockPublisher.published[
        harness.mockPublisher.published.length - 1
      ];
    expect(published).toBeDefined();
    if (published !== undefined) {
      instanceBSubscriber.emitMessage(published.channel, published.message);
    }

    // 3. Instance B rejects it upon receiving broadcast
    expect(
      await instanceB.isRevoked({
        issuer: token.issuer,
        jti: token.jti,
        now: new Date(),
      }),
    ).toBe(true);
    expect(instanceBFilter.has(JSON.stringify([token.issuer, token.jti]))).toBe(
      true,
    );
    await instanceB.close();
  });

  it('falls back to underlying store if seeding fails at boot to avoid failing open', async () => {
    const brokenStore = new RecordingRevocationAdapter();
    brokenStore.listActiveRevocations = jest
      .fn()
      .mockRejectedValue(new Error('DB connection refused'));

    const degradedAdapter = new BloomFilterUserAccessTokenRevocationAdapter({
      underlying: brokenStore,
      bloomFilter: new InProcessBloomFilter(),
    });

    await degradedAdapter.init();

    expect(degradedAdapter.isSeeded).toBe(false);

    // The miss must be checked against the authoritative store.
    await degradedAdapter.isRevoked({
      issuer: 'aihub_test',
      jti: 'token_after_failed_seed',
      now: new Date(),
    });

    expect(brokenStore.isRevokedCalls).toHaveLength(1);
    await degradedAdapter.close();
  });

  it('re-seeds after a failed boot seed without skipping authoritative lookups', async () => {
    jest.useFakeTimers();
    const recoveringStore = new RecordingRevocationAdapter();
    let seedAttempts = 0;
    recoveringStore.listActiveRevocations = jest.fn(async () => {
      seedAttempts += 1;
      if (seedAttempts < 2) {
        throw new Error('DB connection refused');
      }
      return [{ issuer: 'aihub_test', jti: 'seeded_on_retry_jti' }];
    });

    const retryAdapter = new BloomFilterUserAccessTokenRevocationAdapter({
      underlying: recoveringStore,
      bloomFilter: new InProcessBloomFilter(),
    });
    try {
      await retryAdapter.init();
      expect(retryAdapter.isSeeded).toBe(false);

      await jest.advanceTimersByTimeAsync(1_999);
      expect(seedAttempts).toBe(1);
      await jest.advanceTimersByTimeAsync(1);
      expect(retryAdapter.isSeeded).toBe(true);
      expect(seedAttempts).toBe(2);

      // A successful seed does not make a negative filter result authoritative.
      const callsBefore = recoveringStore.isRevokedCalls.length;
      const unrevoked = await retryAdapter.isRevoked({
        issuer: 'aihub_test',
        jti: 'unrevoked_after_recovery',
        now: new Date(),
      });
      expect(unrevoked).toBe(false);
      expect(recoveringStore.isRevokedCalls.length).toBe(callsBefore + 1);
    } finally {
      await retryAdapter.close();
      jest.useRealTimers();
    }
  });

  // #1997: production logged a subscriber connection error once at startup and
  // nothing recorded whether the subscription came back. These pin both the
  // recovery edge and the fact that revocation decisions stay safe meanwhile.
  it('returns to subscribed when Redis reconnects with its remembered subscription', async () => {
    const peerSubscriber = new FakeRedisClient();
    const peer = new BloomFilterUserAccessTokenRevocationAdapter({
      underlying: harness.underlying,
      bloomFilter: new InProcessBloomFilter(),
      redisSubscriber: peerSubscriber,
    });
    const logInfo = jest
      .spyOn(Logger.prototype, 'log')
      .mockImplementation(() => undefined);

    try {
      await peer.init();
      expect(peer.isSubscribed).toBe(true);

      peerSubscriber.emitError(new Error('Redis connection reset'));
      expect(peer.isSubscribed).toBe(false);

      // ioredis re-issues SUBSCRIBE in readyHandler, then emits `ready`.
      peerSubscriber.emitReady();
      expect(peer.isSubscribed).toBe(true);
      expect(logInfo.mock.calls).toContainEqual([
        'Token revocation Redis subscription restored',
      ]);
    } finally {
      await peer.close();
      logInfo.mockRestore();
    }
  });

  it('disconnects both Redis clients when unsubscribe rejects', async () => {
    const subscriber = new FakeRedisClient();
    subscriber.unsubscribeError = new Error('redis down');
    const publisher = new FakeRedisClient();
    const closing = new BloomFilterUserAccessTokenRevocationAdapter({
      underlying: harness.underlying,
      bloomFilter: new InProcessBloomFilter(),
      redisPublisher: publisher,
      redisSubscriber: subscriber,
    });

    await expect(closing.close()).resolves.toBeUndefined();
    expect(subscriber.disconnects).toBe(1);
    expect(publisher.disconnects).toBe(1);
  });

  it('bounds a pending unsubscribe and still disconnects both clients', async () => {
    jest.useFakeTimers();
    const subscriber = new FakeRedisClient();
    subscriber.unsubscribeGate = new Promise<void>(() => undefined);
    const publisher = new FakeRedisClient();
    const closing = new BloomFilterUserAccessTokenRevocationAdapter({
      underlying: harness.underlying,
      bloomFilter: new InProcessBloomFilter(),
      redisPublisher: publisher,
      redisSubscriber: subscriber,
    });

    try {
      const closingPromise = closing.close();
      await jest.advanceTimersByTimeAsync(
        REVOCATION_UNSUBSCRIBE_SHUTDOWN_TIMEOUT_MS,
      );
      await expect(closingPromise).resolves.toBeUndefined();
      expect(subscriber.disconnects).toBe(1);
      expect(publisher.disconnects).toBe(1);
    } finally {
      jest.useRealTimers();
    }
  });
});
