import { Logger } from '@nestjs/common';
import {
  BloomRevocationHarness,
  FakeRedisClient,
} from '../../../../../../test/support/auth/bloom-filter-user-access-token-revocation.adapter.spec-support';
import { BloomFilterUserAccessTokenRevocationAdapter } from './bloom-filter-user-access-token-revocation.adapter';
import { InProcessBloomFilter } from './in-process-bloom-filter';

describe('BloomFilterUserAccessTokenRevocationAdapter', () => {
  const harness = new BloomRevocationHarness();

  beforeEach(() => harness.init());

  afterEach(() => harness.close());
  it('retries a subscription that never landed, then keeps checking the authoritative store', async () => {
    jest.useFakeTimers();
    const subScriber = new FakeRedisClient();
    subScriber.subscribeError = new Error('Redis connection refused');
    const recoveringAdapter = new BloomFilterUserAccessTokenRevocationAdapter({
      underlying: harness.underlying,
      bloomFilter: new InProcessBloomFilter(),
      redisSubscriber: subScriber,
    });
    const logError = jest
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);

    try {
      await recoveringAdapter.init();
      expect(recoveringAdapter.isSubscribed).toBe(false);
      expect(logError).toHaveBeenCalledTimes(1);

      subScriber.subscribeError = undefined;
      await jest.advanceTimersByTimeAsync(5_000);
      expect(recoveringAdapter.isSubscribed).toBe(true);

      // A token revoked while the subscription was down is still rejected: the
      // decision never depends on the in-process filter.
      const token = {
        issuer: 'aihub_test',
        jti: 'revoked_while_unsubscribed',
        effectiveExpiresAt: new Date(Date.now() + 3600_000),
      };
      await harness.adapter.revoke(token);
      expect(
        await recoveringAdapter.isRevoked({
          issuer: token.issuer,
          jti: token.jti,
          now: new Date(),
        }),
      ).toBe(true);
    } finally {
      await recoveringAdapter.close();
      logError.mockRestore();
      jest.useRealTimers();
    }
  });

  it('stops retrying after the attempt bound and says so once', async () => {
    jest.useFakeTimers();
    const deadSubscriber = new FakeRedisClient();
    deadSubscriber.subscribeError = new Error('Redis connection refused');
    const deadAdapter = new BloomFilterUserAccessTokenRevocationAdapter({
      underlying: harness.underlying,
      bloomFilter: new InProcessBloomFilter(),
      redisSubscriber: deadSubscriber,
    });
    const logError = jest
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);

    try {
      await deadAdapter.init();
      for (let attempt = 0; attempt < 6; attempt += 1)
        await jest.advanceTimersByTimeAsync(5_000);

      // One boot error plus one bounded-unavailable line, and no further churn.
      expect(logError.mock.calls).toHaveLength(2);
      expect(logError.mock.calls[1]?.[0]).toContain('authoritative store');
      expect(deadAdapter.isSubscribed).toBe(false);
      expect(
        await deadAdapter.isRevoked({
          issuer: 'aihub_test',
          jti: 'still_checked',
          now: new Date(),
        }),
      ).toBe(false);
      expect(harness.underlying.isRevokedCalls).toHaveLength(1);
    } finally {
      await deadAdapter.close();
      logError.mockRestore();
      jest.useRealTimers();
    }
  });
});
