import {
  beginShutdown,
  waitForBackgroundWork,
} from '@/common/http/runtime/background-work-drain';
import { FakeRedisClient } from '../../../../../../test/support/auth/bloom-filter-user-access-token-revocation.adapter.spec-support';

import { BloomFilterUserAccessTokenRevocationAdapter } from './bloom-filter-user-access-token-revocation.adapter';

type Active = { readonly issuer: string; readonly jti: string };

function stubStore(listActiveRevocations: () => Promise<readonly Active[]>) {
  return {
    listActiveRevocations,
    isRevoked: async () => false,
    revoke: async () => undefined,
  };
}

async function pendingDrain() {
  const drain = waitForBackgroundWork();
  const outcome = Promise.race([
    drain.then(() => 'drained' as const),
    new Promise<'pending'>((resolve) =>
      setTimeout(() => resolve('pending'), 0),
    ),
  ]);
  await jest.advanceTimersByTimeAsync(0);
  return { drain, outcome };
}

function heldSeedStore() {
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const listActiveRevocations = jest.fn(async () => {
    await held;
    return [];
  });
  return {
    release,
    listActiveRevocations,
    store: {
      listActiveRevocations,
      isRevoked: async () => false,
      revoke: async () => undefined,
    },
  };
}

describe('BloomFilterUserAccessTokenRevocationAdapter lifecycle', () => {
  it('holds the shutdown drain until a boot seed settles', async () => {
    jest.useFakeTimers();
    try {
      const { release, store, listActiveRevocations } = heldSeedStore();
      const adapter = new BloomFilterUserAccessTokenRevocationAdapter({
        underlying: store,
      });

      adapter.onApplicationBootstrap();
      await Promise.resolve();
      expect(listActiveRevocations).toHaveBeenCalledTimes(1);

      const { drain, outcome } = await pendingDrain();
      expect(await outcome).toBe('pending');

      release();
      await drain;
      await adapter.close();
    } finally {
      jest.useRealTimers();
    }
  });

  it('holds the shutdown drain for a retry seed pending on the store', async () => {
    jest.useFakeTimers();
    try {
      const { release, store, listActiveRevocations } = heldSeedStore();
      listActiveRevocations.mockRejectedValueOnce(new Error('cold pool'));
      const adapter = new BloomFilterUserAccessTokenRevocationAdapter({
        underlying: store,
      });

      adapter.onApplicationBootstrap();
      await Promise.resolve();
      await Promise.resolve();
      expect(listActiveRevocations).toHaveBeenCalledTimes(1);
      await jest.advanceTimersByTimeAsync(2_000);
      expect(listActiveRevocations).toHaveBeenCalledTimes(2);

      const { drain, outcome } = await pendingDrain();
      expect(await outcome).toBe('pending');

      release();
      await drain;
      await adapter.close();
    } finally {
      jest.useRealTimers();
    }
  });

  it('settles an in-flight seed before close returns and arms no retry after close', async () => {
    jest.useFakeTimers();
    try {
      let rejectRead!: (error: Error) => void;
      const held = new Promise<readonly Active[]>((_resolve, reject) => {
        rejectRead = reject;
      });
      const listActiveRevocations = jest.fn(async () => held);
      const adapter = new BloomFilterUserAccessTokenRevocationAdapter({
        underlying: stubStore(listActiveRevocations),
      });

      adapter.onApplicationBootstrap();
      await Promise.resolve();
      expect(listActiveRevocations).toHaveBeenCalledTimes(1);

      let closed = false;
      const closing = (async () => {
        await adapter.close();
        closed = true;
      })();
      const closingAgain = adapter.close();
      await Promise.resolve();
      expect(closed).toBe(false);

      rejectRead(new Error('store torn down'));
      await closing;
      await closingAgain;
      expect(closed).toBe(true);

      await jest.advanceTimersByTimeAsync(11_000);
      expect(listActiveRevocations).toHaveBeenCalledTimes(1);
    } finally {
      jest.useRealTimers();
    }
  });

  it('arms no subscriber retry when a pending subscribe settles after close', async () => {
    jest.useFakeTimers();
    try {
      const subscriber = new FakeRedisClient();
      const subscribe = jest.spyOn(subscriber, 'subscribe');
      let settleSubscribe!: (error: Error | undefined) => void;
      subscriber.subscribeGate = new Promise<void>((resolve, reject) => {
        settleSubscribe = (error) =>
          error === undefined ? resolve() : reject(error);
      });
      const adapter = new BloomFilterUserAccessTokenRevocationAdapter({
        underlying: stubStore(async () => []),
        redisSubscriber: subscriber,
      });
      await Promise.resolve();
      expect(subscriber.subscribedChannels).toHaveLength(0);

      await adapter.close();
      settleSubscribe(new Error('redis closed'));
      await jest.advanceTimersByTimeAsync(6_000);
      expect(subscribe).toHaveBeenCalledTimes(1);

      await adapter.close();
      settleSubscribe(undefined);
      await jest.advanceTimersByTimeAsync(6_000);
      expect(subscribe).toHaveBeenCalledTimes(1);
    } finally {
      jest.useRealTimers();
    }
  });

  it('stays stopped when a pending subscribe succeeds after close', async () => {
    jest.useFakeTimers();
    try {
      const subscriber = new FakeRedisClient();
      const subscribe = jest.spyOn(subscriber, 'subscribe');
      let settleGate!: () => void;
      subscriber.subscribeGate = new Promise<void>((resolve) => {
        settleGate = resolve;
      });
      const adapter = new BloomFilterUserAccessTokenRevocationAdapter({
        underlying: stubStore(async () => []),
        redisSubscriber: subscriber,
      });
      await Promise.resolve();

      await adapter.close();
      settleGate();
      await Promise.resolve();
      await jest.advanceTimersByTimeAsync(6_000);

      expect(subscribe).toHaveBeenCalledTimes(1);
      expect(adapter.isSubscribed).toBe(false);
      await adapter.close();
    } finally {
      jest.useRealTimers();
    }
  });

  it('starts no seed retry once shutdown has begun', async () => {
    jest.useFakeTimers();
    try {
      const listActiveRevocations = jest.fn(async () => {
        throw new Error('cold pool');
      });
      const adapter = new BloomFilterUserAccessTokenRevocationAdapter({
        underlying: stubStore(listActiveRevocations),
      });

      adapter.onApplicationBootstrap();
      await Promise.resolve();
      await Promise.resolve();
      expect(listActiveRevocations).toHaveBeenCalledTimes(1);

      beginShutdown();
      await jest.advanceTimersByTimeAsync(11_000);
      expect(listActiveRevocations).toHaveBeenCalledTimes(1);
      await adapter.close();
    } finally {
      jest.useRealTimers();
    }
  });
});
