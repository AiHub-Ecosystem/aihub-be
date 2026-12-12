import type { EmailDeliveryPayload } from '@/modules/auth/email-delivery/application/ports/email-delivery-request.port';
import { EmailProviderTransportError } from '@/modules/auth/email-delivery/application/ports/email-sender.port';
import {
  NOW,
  ROW_ID,
  TOKEN,
  claimed,
  harness,
} from '../../../../../../../test/support/auth/email-delivery-poller.spec-support';

describe('EmailDeliveryPoller', () => {
  it('claims only request IDs from committed WAL messages', async () => {
    const { poller, store } = harness();
    store.claimResult = [claimed(), claimed({ id: 'edr_other' })];

    await poller.runOnce({ requestIds: [ROW_ID] });

    expect(store.claims[0]?.ids).toEqual([ROW_ID]);
  });

  it('dispatches MFA security notices without checking credential actionability', async () => {
    const payload: EmailDeliveryPayload = { email: 'person@example.com' };
    const { poller, store, sender, credentials } = harness({ payload });
    store.claimResult = [claimed({ kind: 'mfa_removed_notification' })];

    const summary = await poller.runOnce();

    expect(summary.providerAccepted).toBe(1);
    expect(credentials.checked).toEqual([]);
    expect(sender.sends).toEqual([
      {
        message: {
          recipient: 'person@example.com',
          subject: 'AIHUB two-factor authentication removed',
          text: 'The TOTP second factor was removed from your AIHUB account and all refresh and web sessions were ended. If you did not make this change, contact AIHUB support immediately.',
        },
        idempotencyKey: ROW_ID,
      },
    ]);
  });

  it('renders MFA enabled notices through their own handler', async () => {
    const { poller, store, sender, credentials } = harness({
      payload: { email: 'person@example.com' },
    });
    store.claimResult = [claimed({ kind: 'mfa_enabled_notification' })];

    await poller.runOnce();

    expect(sender.sends[0]?.message).toEqual({
      recipient: 'person@example.com',
      subject: 'AIHUB two-factor authentication enabled',
      text: 'A TOTP second factor was enabled on your AIHUB account. If you did not make this change, contact AIHUB support immediately.',
    });
    expect(credentials.checked).toEqual([]);
  });

  it('hands an actionable verification request to the provider and records acceptance', async () => {
    const { poller, store, sender } = harness();
    store.claimResult = [claimed()];

    const summary = await poller.runOnce();

    expect(sender.sends).toHaveLength(1);
    expect(sender.sends[0]?.message).toMatchObject({
      recipient: 'person@example.com',
      subject: 'Xác minh địa chỉ email AIHUB',
    });
    expect(sender.sends[0]?.message.text).toContain(TOKEN);
    expect(sender.sends[0]?.idempotencyKey).toBe(ROW_ID);
    expect(store.accepted).toEqual([ROW_ID]);
    expect(store.cancelled).toEqual([]);
    expect(summary).toEqual({
      claimed: 1,
      providerAccepted: 1,
      cancelled: 0,
      failed: 0,
      deferred: 0,
      claimedIds: [ROW_ID],
    });
  });

  it('passes an accepted provider message ID to the dispatch store', async () => {
    const { poller, store, sender } = harness();
    store.claimResult = [claimed()];
    sender.response = {
      status: 200,
      retryAfter: undefined,
      providerMessageId: '01a23c43-e71e-72c9-b28c-21631e08a6b1',
    };

    await poller.runOnce();

    expect(store.acceptedProviderMessageIds).toEqual([
      '01a23c43-e71e-72c9-b28c-21631e08a6b1',
    ]);
  });

  it('reconciles a staged provider ID without calling the provider again', async () => {
    const { poller, store, sender } = harness();
    const providerMessageId = '01a23c43-e71e-72c9-b28c-21631e08a6b1';
    store.claimResult = [claimed()];
    sender.response = {
      status: 200,
      retryAfter: undefined,
      providerMessageId,
    };
    store.failMarkProviderAccepted = 1;

    await poller.runOnce();

    store.claimResult = [claimed({ providerMessageId })];
    await poller.runOnce();

    expect(sender.sends).toHaveLength(1);
    expect(store.acceptedProviderMessageIds).toEqual([providerMessageId]);
  });

  it('stages a successful retry provider ID after an earlier handoff and recovers without resending (#2339, #2405)', async () => {
    let currentMs = NOW.getTime();
    const { poller, store, sender } = harness({
      now: () => new Date(currentMs),
    });
    store.claimResult = [claimed()];
    sender.response = { status: 503, retryAfter: undefined };

    expect((await poller.runOnce()).deferred).toBe(1);
    expect(store.providerMessageIds.get(ROW_ID)).toBeUndefined();

    currentMs += 60_000;
    sender.response = {
      status: 200,
      retryAfter: undefined,
      providerMessageId: 'provider-retry-id',
    };
    store.failMarkProviderAccepted = 1;
    await poller.runOnce();

    expect(store.providerMessageIds.get(ROW_ID)).toBe('provider-retry-id');
    expect(store.accepted).toEqual([]);

    store.claimResult = [claimed({ providerMessageId: 'provider-retry-id' })];
    await poller.runOnce();

    expect(sender.sends).toHaveLength(2);
    expect(store.acceptedProviderMessageIds).toEqual(['provider-retry-id']);
  });

  it.each(['missing', 'malformed'] as const)(
    'settles accepted messages and reports a %s provider ID',
    async (reason) => {
      const onProviderMessageIdParseError = jest.fn();
      const { poller, store, sender } = harness({
        onProviderMessageIdParseError,
      });
      store.claimResult = [claimed()];
      sender.response = {
        status: 200,
        retryAfter: undefined,
        providerMessageIdParseError: reason,
      };

      await poller.runOnce();

      expect(store.acceptedProviderMessageIds).toEqual([undefined]);
      expect(onProviderMessageIdParseError).toHaveBeenCalledWith(
        'verification_email',
        reason,
      );
    },
  );

  it('settles acceptance even when the parse-error signal fails', async () => {
    const { poller, store, sender } = harness({
      onProviderMessageIdParseError: () => {
        throw new Error('metric unavailable');
      },
    });
    store.claimResult = [claimed()];
    sender.response = {
      status: 200,
      retryAfter: undefined,
      providerMessageIdParseError: 'missing',
    };

    await poller.runOnce();

    expect(store.acceptedProviderMessageIds).toEqual([undefined]);
  });

  it('reports queue-to-first-handoff latency once, on the first attempt only', async () => {
    const handoffs: { kind: string; latencyMs: number }[] = [];
    const { poller, store } = harness({
      now: () => new Date(NOW.getTime() + 1_500),
      onFirstProviderHandoff: (handoff) => handoffs.push(handoff),
    });
    store.firstHandoffs.add('edr_retried');
    store.claimResult = [
      claimed(),
      claimed({ id: 'edr_retried', attempts: 1, lastAttemptAt: NOW }),
    ];

    await poller.runOnce();

    expect(handoffs).toEqual([
      { kind: 'verification_email', latencyMs: 1_500 },
    ]);
  });

  it('does not report a handoff when transport never confirms provider receipt', async () => {
    const handoffs: number[] = [];
    const { poller, store, sender } = harness({
      onFirstProviderHandoff: ({ latencyMs }) => handoffs.push(latencyMs),
    });
    store.claimResult = [claimed()];
    sender.failure = new EmailProviderTransportError();
    await poller.runOnce();
    expect(handoffs).toEqual([]);
  });

  it('does not sample a refunded provider handoff twice on a later retry', async () => {
    const handoffs: number[] = [];
    let now = NOW;
    const { poller, store, sender } = harness({
      now: () => now,
      onFirstProviderHandoff: ({ latencyMs }) => handoffs.push(latencyMs),
    });
    store.claimResult = [claimed()];
    sender.response = { status: 503, retryAfter: undefined };
    await poller.runOnce();
    now = new Date(NOW.getTime() + 120_000);
    sender.response = { status: 202, retryAfter: undefined };
    await poller.runOnce();
    expect(sender.sends).toHaveLength(2);
    expect(handoffs).toHaveLength(1);
  });
});
