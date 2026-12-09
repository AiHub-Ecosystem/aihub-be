import {
  FakeEmailSendRateLimiter,
  NOW,
  ROW_ID,
  VERIFICATION_PAYLOAD,
  claimed,
  harness,
} from '../../../../../../../test/support/auth/email-delivery-poller.spec-support';

function delayedReservation(delayMs: number, batchSize = 1) {
  let current = NOW.getTime();
  let dailyReservations = 0;
  let renewedUntil: Date | undefined;
  const rateLimiter = new FakeEmailSendRateLimiter();
  const built = harness({
    batchSize,
    now: () => new Date(current),
    rateLimiter,
    dailySendBudget: {
      reserve: async () => {
        dailyReservations += 1;
        return { reserved: true };
      },
    },
  });
  built.store.claimResult = [claimed({ attempts: 2, lastAttemptAt: NOW })];
  const reserve = built.store.reserveAttempt.bind(built.store);
  built.store.reserveAttempt = async (input) => {
    const result = await reserve(input);
    renewedUntil = input.leaseExpiresAt;
    current += delayMs;
    return result;
  };
  return {
    ...built,
    rateLimiter,
    dailyReservations: () => dailyReservations,
    renewedUntil: () => renewedUntil,
  };
}

describe('EmailDeliveryPoller bounded lease protection (#1348)', () => {
  it.each([1, 5_000])(
    'sends a short batch after a %i ms reservation, including exactly 15 seconds remaining',
    async (delay) => {
      const { poller, sender, store, renewedUntil } = delayedReservation(delay);
      expect((await poller.runOnce()).providerAccepted).toBe(1);
      expect(sender.sends).toHaveLength(1);
      expect(store.unspent).toEqual([]);
      expect(renewedUntil()).toEqual(new Date(NOW.getTime() + 20_000));
    },
  );

  it('refunds a slow reservation and defers from fresh time without a provider call', async () => {
    const { poller, store, sender, rateLimiter, dailyReservations } =
      delayedReservation(5_001);
    expect((await poller.runOnce()).deferred).toBe(1);
    expect(sender.sends).toEqual([]);
    expect(store.unspent).toEqual([
      {
        id: ROW_ID,
        previousAttempts: 2,
        previousAttemptAt: NOW,
        retryAt: new Date('2026-10-05T12:01:05.001Z'),
      },
    ]);
    expect(rateLimiter.reservations).toBe(1);
    expect(dailyReservations()).toBe(1);
    await poller.runOnce();
    expect(store.reserved).toEqual([ROW_ID]);
  });

  it('holds new claims while a failed refund remains pending, then retries the same release', async () => {
    const { poller, store, sender } = delayedReservation(5_001);
    const release = store.releaseUnspentAttempt.bind(store);
    let unavailable = true;
    store.releaseUnspentAttempt = async (input) => {
      if (unavailable) throw new Error('refund unavailable');
      await release(input);
    };
    await poller.runOnce();
    await poller.runOnce();
    expect(store.claims).toHaveLength(1);
    expect(store.reserved).toEqual([ROW_ID]);
    expect(sender.sends).toEqual([]);
    unavailable = false;
    await poller.runOnce();
    expect(store.unspent).toHaveLength(1);
    expect(store.reserved).toEqual([ROW_ID]);
  });

  it('retains the default batch renewal budget after 90 seconds in reservation', async () => {
    const { poller, sender, renewedUntil } = delayedReservation(90_000, 10);
    expect((await poller.runOnce()).providerAccepted).toBe(1);
    expect(sender.sends).toHaveLength(1);
    expect(renewedUntil()).toEqual(new Date(NOW.getTime() + 105_000));
  });

  it('uses a later durable expiry returned by reservation for its handoff decision', async () => {
    const { poller, sender, store } = delayedReservation(5_001);
    const reserve = store.reserveAttempt.bind(store);
    store.reserveAttempt = async (input) => {
      await reserve(input);
      return { leaseExpiresAt: new Date(NOW.getTime() + 30_000) };
    };
    expect((await poller.runOnce()).providerAccepted).toBe(1);
    expect(sender.sends).toHaveLength(1);
    expect(store.unspent).toEqual([]);
  });

  it('keeps credential expiry terminal even when reservation leaves too little protection', async () => {
    const { poller, store, sender } = delayedReservation(
      Date.parse(VERIFICATION_PAYLOAD.expiresAt) - NOW.getTime(),
    );
    expect((await poller.runOnce()).cancelled).toBe(1);
    expect(store.cancelled).toEqual([
      { id: ROW_ID, reason: 'credential_expired' },
    ]);
    expect(store.unspent).toEqual([]);
    expect(sender.sends).toEqual([]);
  });

  it('keeps kind-specific failure terminal when the reservation outlasts its delivery window', async () => {
    let current = NOW.getTime();
    const { poller, store, sender } = harness({
      batchSize: 1,
      now: () => new Date(current),
      payload: { email: 'person@example.com' },
    });
    store.claimResult = [
      claimed({ kind: 'account_closure_confirmation_email' }),
    ];
    const reserve = store.reserveAttempt.bind(store);
    store.reserveAttempt = async (input) => {
      const result = await reserve(input);
      current += 24 * 60 * 60 * 1_000;
      return result;
    };
    expect((await poller.runOnce()).failed).toBe(1);
    expect(store.failed).toEqual([
      { id: ROW_ID, errorCode: 'delivery_window_expired' },
    ]);
    expect(store.unspent).toEqual([]);
    expect(sender.sends).toEqual([]);
  });
});
