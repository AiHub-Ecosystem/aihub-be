import { DEFER_RETRY_MS } from '@/modules/auth/email-delivery/application/poller/email-delivery-poller';
import { EmailProviderTransportError } from '@/modules/auth/email-delivery/application/ports/email-sender.port';
import { EMAIL_PROVIDER_RATE_LIMIT_RETRY_MS } from '@/modules/auth/email-delivery/application/send-policy/email-provider-retry-after.policy';
import {
  NOW,
  ROW_ID,
  claimed,
  harness,
} from '../../../../../../../test/support/auth/email-delivery-poller.spec-support';

describe('EmailDeliveryPoller', () => {
  it('refunds an attempt and pauses the rest of the batch after a provider-wide 5xx', async () => {
    const { poller, store, sender, outageCircuit } = harness();
    outageCircuit.permit = { allowed: true, probeToken: 'probe-token' };
    store.claimResult = [
      claimed({ id: 'edr_first', attempts: 2 }),
      claimed({ id: 'edr_second' }),
    ];
    sender.response = { status: 503, retryAfter: undefined };

    const summary = await poller.runOnce();

    expect(store.unspent).toMatchObject([
      {
        id: 'edr_first',
        previousAttempts: 2,
        previousAttemptAt: null,
      },
    ]);
    expect(store.unspent[0]?.retryAt).toBeInstanceOf(Date);
    expect(outageCircuit.failures).toEqual([0]);
    expect(outageCircuit.failedProbeTokens).toEqual(['probe-token']);
    expect(sender.sends).toHaveLength(1);
    expect(store.deferred).toContain('edr_second');
    expect(store.attempts).toEqual([]);
    expect(store.failed).toEqual([]);
    expect(summary.deferred).toBe(2);
  });

  it('releases the probe when recording the provider failure itself fails', async () => {
    const { poller, store, sender, outageCircuit } = harness();
    outageCircuit.permit = { allowed: true, probeToken: 'probe-token' };
    outageCircuit.recordFailureError = new Error('connection lost');
    store.claimResult = [claimed(), claimed({ id: 'edr_second' })];
    sender.response = { status: 503, retryAfter: undefined };

    const summary = await poller.runOnce();

    // Nothing reached shared state, so the probe must go back or every other
    // instance waits out the outage key's TTL (#1113).
    expect(outageCircuit.releases).toEqual(['probe-token']);
    expect(outageCircuit.failures).toEqual([]);
    expect(store.unspent).toHaveLength(1);
    expect(store.deferred).toContain('edr_second');
    expect(summary.deferred).toBe(2);
  });

  it('releases the probe when closing the circuit after a successful send fails', async () => {
    const { poller, store, outageCircuit } = harness();
    outageCircuit.permit = { allowed: true, probeToken: 'probe-token' };
    outageCircuit.recordReachableError = new Error('connection lost');
    store.claimResult = [claimed()];

    const summary = await poller.runOnce();

    // The circuit state the DEL could not clear still holds the probe; it goes
    // back or every other instance waits out the stale margin (#1113).
    expect(outageCircuit.releases).toEqual(['probe-token']);
    expect(store.accepted).toEqual([ROW_ID]);
    expect(summary.providerAccepted).toBe(1);
  });

  it('keeps mail queued through more than three provider failures, then delivers it', async () => {
    let now = new Date(NOW);
    const { poller, store, sender } = harness({ now: () => new Date(now) });
    sender.response = { status: 503, retryAfter: undefined };

    for (let failure = 0; failure < 4; failure += 1) {
      store.claimResult = [claimed({ attempts: 0 })];
      await poller.runOnce();
      now = new Date(now.getTime() + 5_000);
    }

    sender.response = { status: 202, retryAfter: undefined };
    store.claimResult = [claimed({ attempts: 0 })];
    await poller.runOnce();

    expect(sender.sends).toHaveLength(5);
    expect(store.unspent).toHaveLength(4);
    expect(
      store.unspent.every((attempt) => attempt.previousAttempts === 0),
    ).toBe(true);
    expect(store.attempts).toEqual([]);
    expect(store.failed).toEqual([]);
    expect(store.accepted).toEqual([ROW_ID]);
  });

  it('does not reserve a send or spend an attempt while the shared circuit is open', async () => {
    const { poller, store, sender, outageCircuit } = harness();
    outageCircuit.permit = { allowed: false, retryAfterMs: 12_000 };
    store.claimResult = [claimed({ attempts: 2 })];

    const summary = await poller.runOnce();

    expect(store.reserved).toEqual([]);
    expect(store.attempts).toEqual([]);
    expect(sender.sends).toEqual([]);
    expect(store.deferredUntil).toEqual([new Date(NOW.getTime() + 12_000)]);
    expect(summary.deferred).toBe(1);
  });

  it('continues stale and terminal reconciliation while shared sends are paused', async () => {
    const { poller, store, outageCircuit } = harness();
    outageCircuit.permit = { allowed: false, retryAfterMs: 12_000 };
    store.stale = [claimed({ id: 'edr_stale', status: 'cancelled' })];
    store.exhausted = [
      claimed({
        id: 'edr_exhausted',
        status: 'failed',
        lastErrorCode: 'timeout',
      }),
    ];
    store.claimResult = [claimed()];

    const summary = await poller.runOnce();

    expect(store.staleCutoffs).toHaveLength(2);
    expect(summary.cancelled).toBe(1);
    expect(store.reported).toEqual(['edr_exhausted']);
    expect(store.deferred).toContain(ROW_ID);
  });

  it('treats a Resend fetch rejection as provider-wide and refunds the attempt', async () => {
    const { poller, store, sender, outageCircuit } = harness();
    store.claimResult = [claimed({ attempts: 1 })];
    sender.failure = new EmailProviderTransportError();

    await poller.runOnce();

    expect(outageCircuit.failures).toEqual([0]);
    expect(store.unspent).toHaveLength(1);
    expect(store.attempts).toEqual([]);
    expect(store.failed).toEqual([]);
  });

  it.each([400, 422] as const)(
    'fails a %s response after one provider attempt',
    async (status) => {
      const terminalFailures: unknown[] = [];
      const { poller, store, sender, outageCircuit } = harness({
        onTerminalFailure: (failure) => terminalFailures.push(failure),
      });
      store.claimResult = [claimed()];
      sender.response = { status, retryAfter: undefined };

      const summary = await poller.runOnce();

      expect(sender.sends).toHaveLength(1);
      expect(store.failed).toEqual([
        { id: ROW_ID, errorCode: 'provider_permanent_rejection' },
      ]);
      expect(store.attempts).toEqual([]);
      expect(outageCircuit.reachable).toBe(1);
      expect(summary.failed).toBe(1);
      expect(terminalFailures).toEqual([
        {
          id: ROW_ID,
          kind: 'verification_email',
          errorCode: 'provider_permanent_rejection',
        },
      ]);
    },
  );

  it.each([401, 403] as const)(
    'holds the queue and emits one configuration alert for %s',
    async (status) => {
      const alerts: { status: number }[] = [];
      const { poller, store, sender, outageCircuit } = harness({
        onProviderConfigurationFailure: (failure) => alerts.push(failure),
      });
      store.claimResult = [claimed(), claimed({ id: 'edr_second' })];
      sender.response = { status, retryAfter: undefined };

      const summary = await poller.runOnce();

      expect(sender.sends).toHaveLength(1);
      expect(store.unspent).toEqual([
        {
          id: ROW_ID,
          previousAttempts: 0,
          previousAttemptAt: null,
          retryAt: new Date(NOW.getTime() + DEFER_RETRY_MS),
        },
      ]);
      expect(store.deferred).toEqual([ROW_ID, 'edr_second']);
      expect(outageCircuit.reachable).toBe(1);
      expect(alerts).toEqual([{ status }]);
      expect(summary.deferred).toBe(2);

      await poller.runOnce();

      expect(sender.sends).toHaveLength(1);
      expect(alerts).toEqual([{ status }]);
    },
  );

  it('alerts and retries the attempt rollback before exhausted-row reconciliation', async () => {
    const alerts: { status: number }[] = [];
    const { poller, store, sender } = harness({
      onProviderConfigurationFailure: (failure) => alerts.push(failure),
    });
    store.claimResult = [claimed({ attempts: 2 })];
    sender.response = { status: 401, retryAfter: undefined };
    const order: string[] = [];
    let releaseCalls = 0;
    const releaseUnspentAttempt = store.releaseUnspentAttempt.bind(store);
    store.releaseUnspentAttempt = async (input) => {
      releaseCalls += 1;
      if (releaseCalls === 1) throw new Error('store is unavailable');
      order.push('release');
      await releaseUnspentAttempt(input);
    };
    store.failExhausted = async () => {
      order.push('exhausted');
      return [];
    };

    await poller.runOnce();
    await poller.runOnce();

    expect(sender.sends).toHaveLength(1);
    expect(alerts).toEqual([{ status: 401 }]);
    expect(order).toEqual(['exhausted', 'release', 'exhausted']);
    expect(store.unspent).toHaveLength(1);
  });

  it('defers 429 without spending an attempt and honours Retry-After', async () => {
    const { poller, store, sender, outageCircuit } = harness();
    const previousAttemptAt = new Date(NOW.getTime() - 60_000);
    store.claimResult = [
      claimed({ attempts: 1, lastAttemptAt: previousAttemptAt }),
    ];
    sender.response = { status: 429, retryAfter: '30' };

    const summary = await poller.runOnce();

    expect(store.unspent).toEqual([
      {
        id: ROW_ID,
        previousAttempts: 1,
        previousAttemptAt,
        retryAt: new Date(NOW.getTime() + 30_000),
      },
    ]);
    expect(store.attempts).toEqual([]);
    expect(summary.deferred).toBe(1);
    expect(outageCircuit.failures).toEqual([30_000]);

    await poller.runOnce();

    expect(store.claims).toHaveLength(1);
    expect(sender.sends).toHaveLength(1);
  });

  it('measures delta Retry-After from when the provider responds', async () => {
    let currentTime = NOW;
    const { poller, store, sender } = harness({ now: () => currentTime });
    store.claimResult = [claimed()];
    jest.spyOn(sender, 'send').mockImplementation(async () => {
      currentTime = new Date(NOW.getTime() + 20_000);
      return { status: 429, retryAfter: '30' };
    });

    await poller.runOnce();

    expect(store.deferredUntil).toEqual([new Date(NOW.getTime() + 50_000)]);
  });

  it('accepts Retry-After HTTP dates and defaults for absent or invalid values', async () => {
    const httpDate = harness();
    httpDate.store.claimResult = [claimed()];
    httpDate.sender.response = {
      status: 429,
      retryAfter: 'Mon, 05 Oct 2026 12:00:30 GMT',
    };

    await httpDate.poller.runOnce();

    expect(httpDate.store.deferredUntil).toEqual([
      new Date(NOW.getTime() + 30_000),
    ]);

    for (const retryAfter of [
      'Monday, 05-Oct-26 12:00:30 GMT',
      'Mon Oct  5 12:00:30 2026',
    ]) {
      const obsoleteHttpDate = harness();
      obsoleteHttpDate.store.claimResult = [claimed()];
      obsoleteHttpDate.sender.response = { status: 429, retryAfter };

      await obsoleteHttpDate.poller.runOnce();

      expect(obsoleteHttpDate.store.deferredUntil).toEqual([
        new Date(NOW.getTime() + 30_000),
      ]);
    }

    for (const retryAfter of [
      undefined,
      'not-a-date',
      '10/05/2026 12:00:30 PM',
      'Tue, 05 Oct 2026 12:00:30 GMT',
    ]) {
      const defaultDelay = harness();
      defaultDelay.store.claimResult = [claimed()];
      defaultDelay.sender.response = { status: 429, retryAfter };

      await defaultDelay.poller.runOnce();

      expect(defaultDelay.store.deferredUntil).toEqual([
        new Date(NOW.getTime() + EMAIL_PROVIDER_RATE_LIMIT_RETRY_MS),
      ]);
    }

    const overFiftyYears = harness();
    overFiftyYears.store.claimResult = [claimed()];
    overFiftyYears.sender.response = {
      status: 429,
      retryAfter: 'Saturday, 23-Oct-76 12:00:30 GMT',
    };
    await overFiftyYears.poller.runOnce();
    expect(overFiftyYears.store.deferredUntil).toEqual([
      new Date(NOW.getTime() + 5_000),
    ]);

    const exactlyFiftyYears = harness();
    exactlyFiftyYears.store.claimResult = [claimed()];
    exactlyFiftyYears.sender.response = {
      status: 429,
      retryAfter: 'Monday, 05-Oct-76 12:00:00 GMT',
    };
    await exactlyFiftyYears.poller.runOnce();
    expect(exactlyFiftyYears.store.deferredUntil).toEqual([
      new Date('2076-10-05T12:00:00.000Z'),
    ]);
  });

  it('clamps oversized numeric Retry-After values to the maximum date', async () => {
    const { poller, store, sender } = harness();
    store.claimResult = [claimed()];
    sender.response = { status: 429, retryAfter: '9'.repeat(400) };

    await poller.runOnce();

    expect(store.deferredUntil).toEqual([new Date(8_640_000_000_000_000)]);
  });

  it('retries unclassified 4xx responses under the bounded default policy', async () => {
    const { poller, store, sender, outageCircuit } = harness();
    store.claimResult = [claimed()];
    sender.response = { status: 404, retryAfter: undefined };

    await poller.runOnce();

    expect(store.attempts).toEqual([
      { id: ROW_ID, errorCode: 'provider_rejected' },
    ]);
    expect(store.failed).toEqual([]);
    expect(outageCircuit.reachable).toBe(1);
  });
});
