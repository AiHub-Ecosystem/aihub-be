import { EmailDeliveryPoller } from '@/modules/auth/email-delivery/application/poller/email-delivery-poller';
import { type EmailSenderPort } from '@/modules/auth/email-delivery/application/ports/email-sender.port';
import {
  FakeCredentials,
  FakeEmailProviderOutageCircuit,
  FakeEmailSendRateLimiter,
  FakeStore,
  NOW,
  ROW_ID,
  TOKEN_HASH,
  VERIFICATION_PAYLOAD,
  claimed,
  harness,
  sealed,
} from '../../../../../../../test/support/auth/email-delivery-poller.spec-support';

describe('EmailDeliveryPoller', () => {
  it('gives up on the third attempt instead of scheduling a fourth', async () => {
    const { poller, store, sender } = harness();
    store.claimResult = [claimed({ attempts: 2 })];
    sender.failure = new Error('Resend email delivery failed');

    const summary = await poller.runOnce();

    expect(store.failed).toEqual([
      { id: ROW_ID, errorCode: 'provider_rejected' },
    ]);
    expect(store.attempts).toEqual([]);
    expect(summary.failed).toBe(1);
  });

  it('reports an attempt timeout as its own error code', async () => {
    const { poller, store, sender } = harness();
    store.claimResult = [claimed({ attempts: 2 })];
    sender.failure = Object.assign(new Error('aborted'), {
      name: 'TimeoutError',
    });

    await poller.runOnce();

    expect(store.failed[0]?.errorCode).toBe('timeout');
  });

  it('cancels a request whose credential expiry has passed without calling the provider', async () => {
    const { poller, store, credentials, sender } = harness({
      payload: {
        ...VERIFICATION_PAYLOAD,
        expiresAt: new Date(NOW.getTime() - 1).toISOString(),
      },
    });
    store.claimResult = [claimed()];

    const summary = await poller.runOnce();

    expect(sender.sends).toEqual([]);
    expect(store.cancelled).toEqual([
      { id: ROW_ID, reason: 'credential_expired' },
    ]);
    expect(credentials.checked).toEqual([]);
    expect(summary.cancelled).toBe(1);
  });

  it('cancels a request whose credential expires at this very instant', async () => {
    const { poller, store, sender } = harness({
      payload: { ...VERIFICATION_PAYLOAD, expiresAt: NOW.toISOString() },
    });
    store.claimResult = [claimed()];

    await poller.runOnce();

    expect(sender.sends).toEqual([]);
    expect(store.cancelled[0]?.reason).toBe('credential_expired');
  });

  it('cancels a request whose credential was superseded before dispatch', async () => {
    const { poller, store, sender } = harness({ credential: 'closed' });
    store.claimResult = [claimed()];

    const summary = await poller.runOnce();

    expect(sender.sends).toEqual([]);
    expect(store.cancelled).toEqual([{ id: ROW_ID, reason: 'not_actionable' }]);
    expect(summary).toEqual({
      claimed: 1,
      providerAccepted: 0,
      cancelled: 1,
      failed: 0,
      deferred: 0,
      claimedIds: [ROW_ID],
    });
  });

  it('cancels a request whose credential was revoked before dispatch', async () => {
    const { poller, store, sender } = harness({ credential: 'missing' });
    store.claimResult = [claimed()];

    await poller.runOnce();

    expect(sender.sends).toEqual([]);
    expect(store.cancelled[0]?.reason).toBe('not_actionable');
  });

  it('cancels a request the credential store reports as expired', async () => {
    const { poller, store } = harness({ credential: 'expired' });
    store.claimResult = [claimed()];

    await poller.runOnce();

    expect(store.cancelled[0]?.reason).toBe('credential_expired');
  });

  it('checks actionability against the credential hash, never the raw token', async () => {
    const { poller, store, credentials } = harness();
    store.claimResult = [claimed()];

    await poller.runOnce();

    expect(credentials.checked).toEqual([
      { kind: 'verification_email', tokenHash: TOKEN_HASH },
    ]);
  });

  it('keeps dispatching the rest of a batch when one request fails', async () => {
    let call = 0;
    const failingThenWorking = {
      async send() {
        call += 1;
        if (call === 1) throw new Error('Resend email delivery failed');
        return { status: 202, retryAfter: undefined };
      },
    } as EmailSenderPort;
    const store = new FakeStore();
    const first = new EmailDeliveryPoller(
      store,
      new FakeCredentials(),
      sealed(VERIFICATION_PAYLOAD),
      failingThenWorking,
      new FakeEmailSendRateLimiter(),
      new FakeEmailProviderOutageCircuit(),
      (): Date => NOW,
      { hash: () => TOKEN_HASH },
      { owner: 'instance-a' },
    );
    store.claimResult = [
      claimed({ id: 'edr_first' }),
      claimed({ id: 'edr_second' }),
    ];

    const summary = await first.runOnce();

    expect(store.attempts).toEqual([
      { id: 'edr_first', errorCode: 'provider_rejected' },
    ]);
    expect(store.accepted).toEqual(['edr_second']);
    expect(summary).toEqual({
      claimed: 2,
      providerAccepted: 1,
      cancelled: 0,
      failed: 0,
      deferred: 0,
      claimedIds: ['edr_first', 'edr_second'],
    });
  });
});
