import { DEFER_RETRY_MS } from '@/modules/auth/email-delivery/application/poller/email-delivery-poller';
import {
  FakeInvitationEmailRateLimiter,
  INVITATION_PAYLOAD,
  NOW,
  ROW_ID,
  TOKEN,
  VERIFICATION_PAYLOAD,
  claimed,
  harness,
} from '../../../../../../../test/support/auth/email-delivery-poller.spec-support';

describe('EmailDeliveryPoller', () => {
  it('sends a password reset request for its own kind', async () => {
    const { poller, store, sender } = harness();
    store.claimResult = [claimed({ kind: 'password_reset_email' })];

    await poller.runOnce();

    expect(sender.sends[0]?.message.subject).toBe('Đặt lại mật khẩu AIHUB');
    expect(store.accepted).toEqual([ROW_ID]);
  });

  it('sends the organization invitation with the name and role it was committed with', async () => {
    const { poller, store, sender } = harness({
      payload: {
        ...VERIFICATION_PAYLOAD,
        organizationName: 'Resonance',
        role: 'admin',
        inviterUsername: 'alice',
      },
    });
    store.claimResult = [
      claimed({ id: 'edr_invite', kind: 'organization_invite_email' }),
    ];

    await poller.runOnce();

    expect(sender.sends[0]?.message.subject).toBe(
      'Lời mời tham gia một tổ chức trên AIHUB',
    );
    expect(sender.sends[0]?.message.text).toContain(
      'alice mời bạn tham gia tổ chức “Resonance” trên AIHUB với vai trò quản trị viên.',
    );
    expect(sender.sends[0]?.message.text).toContain(TOKEN);
    expect(sender.sends[0]?.idempotencyKey).toBe('edr_invite');
  });

  it('still sends a request queued before the inviter was sealed into its payload', async () => {
    const { poller, store, sender } = harness({
      payload: {
        ...VERIFICATION_PAYLOAD,
        organizationName: 'Resonance',
        role: 'admin',
      },
    });
    store.claimResult = [
      claimed({ id: 'edr_invite', kind: 'organization_invite_email' }),
    ];

    await poller.runOnce();

    expect(sender.sends[0]?.message.subject).toBe(
      'Lời mời tham gia một tổ chức trên AIHUB',
    );
    expect(sender.sends[0]?.message.text).toContain(
      'mời bạn tham gia tổ chức “Resonance” trên AIHUB với vai trò quản trị viên.',
    );
  });

  it('carries the same provider idempotency key on every attempt of one request', async () => {
    const { poller, store, sender } = harness();
    sender.failure = new Error('Resend email delivery failed');

    store.claimResult = [claimed({ attempts: 0 })];
    await poller.runOnce();
    store.claimResult = [claimed({ attempts: 1 })];
    await poller.runOnce();
    store.claimResult = [claimed({ attempts: 2 })];
    sender.failure = undefined;
    await poller.runOnce();

    expect(sender.sends.map((send) => send.idempotencyKey)).toEqual([
      ROW_ID,
      ROW_ID,
      ROW_ID,
    ]);
  });

  it('reserves the attempt before calling the provider, not after it answers', async () => {
    // A transition that fails after the provider already ran is swallowed, so
    // the only record that a provider call happened is the one taken before it.
    const { poller, store, sender } = harness();
    store.markProviderAccepted = async () => {
      throw new Error('store is unavailable');
    };
    store.claimResult = [claimed({ attempts: 1 })];

    await poller.runOnce();

    expect(store.reserved).toEqual([ROW_ID]);
    expect(sender.sends).toHaveLength(1);
    // The attempt the provider spent is already counted; the failed transition
    // adds nothing on top of it.
    expect(store.accepted).toEqual([]);
  });

  it('never calls the provider when the Undeliverable Recipient check cannot run', async () => {
    // The check lives in the reservation, so a lookup that fails must leave the
    // request unsent rather than read as an empty list (#2237).
    const { poller, store, sender } = harness();
    store.reserveAttempt = async () => {
      throw new Error('undeliverable recipient lookup is unavailable');
    };
    store.claimResult = [claimed()];

    await poller.runOnce();

    expect(sender.sends).toEqual([]);
    expect(store.cancelled).toEqual([]);
  });

  it('spends no capacity at all while an active listing depends on a missing key', async () => {
    const reserve = jest.fn().mockResolvedValue({ reserved: true });
    const held = jest.fn();
    const { poller, store, sender, rateLimiter } = harness({
      dailySendBudget: { reserve },
      onUndeliverableKeyHeld: held,
    });
    store.unavailableListing = true;
    store.claimResult = [claimed()];

    const summary = await poller.runOnce();

    expect(store.reserved).toEqual([]);
    expect(store.attempts).toEqual([]);
    expect(rateLimiter.reservations).toBe(0);
    expect(reserve).not.toHaveBeenCalled();
    expect(store.deferred).toEqual([ROW_ID]);
    expect(store.deferredUntil).toEqual([
      new Date(NOW.getTime() + DEFER_RETRY_MS),
    ]);
    expect(held).toHaveBeenCalledTimes(1);
    expect(sender.sends).toEqual([]);
    expect(summary.deferred).toBe(1);
  });

  it('does not consume the invitation recipient allowance while held', async () => {
    const invitationEmailRateLimiter = new FakeInvitationEmailRateLimiter();
    const { poller, store, sender } = harness({
      payload: INVITATION_PAYLOAD,
      invitationEmailRateLimiter,
    });
    store.unavailableListing = true;
    store.claimResult = [claimed({ kind: 'organization_invite_email' })];

    await poller.runOnce();

    expect(invitationEmailRateLimiter.calls).toEqual([]);
    expect(store.deferred).toEqual([ROW_ID]);
    expect(sender.sends).toEqual([]);
  });

  it('holds at the reservation statement when the listing appears after the early check', async () => {
    const reserve = jest.fn().mockResolvedValue({ reserved: true });
    const { poller, store, sender, rateLimiter } = harness({
      dailySendBudget: { reserve },
    });
    store.unavailableListing = false;
    store.reserveAttempt = async () => 'held_unavailable_listing';
    store.claimResult = [claimed()];

    const summary = await poller.runOnce();

    expect(store.attempts).toEqual([]);
    expect(store.cancelled).toEqual([]);
    expect(rateLimiter.reservations).toBe(1);
    expect(reserve).toHaveBeenCalledTimes(1);
    expect(store.deferred).toEqual([ROW_ID]);
    expect(sender.sends).toEqual([]);
    expect(summary.deferred).toBe(1);
  });

  it('keeps a request queued without spending an attempt when the shared rate cap is full', async () => {
    const { poller, store, sender } = harness({
      rateReservation: { reserved: false, retryAfterMs: 750 },
    });
    store.claimResult = [claimed()];

    const summary = await poller.runOnce();

    expect(store.reserved).toEqual([]);
    expect(store.attempts).toEqual([]);
    expect(store.deferred).toEqual([ROW_ID]);
    expect(store.deferredUntil).toEqual([new Date(NOW.getTime() + 750)]);
    expect(sender.sends).toEqual([]);
    expect(summary.deferred).toBe(1);
  });

  it('keeps over-budget mail queued until the credential expires or the budget resets', async () => {
    const reserve = jest.fn().mockResolvedValue({
      reserved: false,
      retryAfterMs: 12 * 60 * 60 * 1000,
    });
    const { poller, store, sender } = harness({
      dailySendBudget: { reserve },
    });
    store.claimResult = [claimed()];

    const summary = await poller.runOnce();

    expect(reserve).toHaveBeenCalledWith('priority');
    expect(store.reserved).toEqual([]);
    expect(store.deferredUntil).toEqual([
      new Date(Date.parse(VERIFICATION_PAYLOAD.expiresAt)),
    ]);
    expect(sender.sends).toEqual([]);
    expect(summary.deferred).toBe(1);
  });

  it('defers excess invitation delivery without rejecting the queued invitation', async () => {
    const invitationEmailRateLimiter = new FakeInvitationEmailRateLimiter();
    invitationEmailRateLimiter.result = {
      allowed: false,
      retryAfterMs: 4_321,
    };
    const { poller, store, sender } = harness({
      payload: INVITATION_PAYLOAD,
      invitationEmailRateLimiter,
    });
    store.claimResult = [claimed({ kind: 'organization_invite_email' })];

    const summary = await poller.runOnce();

    expect(invitationEmailRateLimiter.calls[0]).toEqual({
      scope: 'organization_invitation_email',
      key: 'person@example.com',
      limit: 3,
      windowMs: 24 * 60 * 60 * 1000,
    });
    expect(store.deferred).toEqual([ROW_ID]);
    expect(store.deferredUntil).toEqual([new Date(NOW.getTime() + 4_321)]);
    expect(store.reserved).toEqual([]);
    expect(sender.sends).toEqual([]);
    expect(summary.deferred).toBe(1);
  });

  it('spends no attempt on a request it cancels before calling the provider', async () => {
    const { poller, store } = harness({ credential: 'closed' });
    store.claimResult = [claimed()];

    await poller.runOnce();

    expect(store.reserved).toEqual([]);
    expect(store.cancelled).toEqual([{ id: ROW_ID, reason: 'not_actionable' }]);
  });

  it('records a retriable failure while attempts remain under the cap', async () => {
    const { poller, store, sender } = harness();
    store.claimResult = [claimed({ attempts: 1 })];
    sender.failure = new Error('Resend email delivery failed');

    const summary = await poller.runOnce();

    expect(store.attempts).toEqual([
      { id: ROW_ID, errorCode: 'provider_rejected' },
    ]);
    expect(store.failed).toEqual([]);
    expect(summary.failed).toBe(0);
  });
});
