import { MAX_CREDENTIAL_LIFETIME_MS } from '@/modules/auth/email-delivery/application/poller/email-delivery-poller';
import {
  API_KEY_NEAR_EXPIRY_WINDOW_MS,
  type ApiKeyNearExpiryNotificationPayload,
  type EmailNoticeResolvers,
} from '@/modules/auth/email-delivery/application/ports/email-delivery-request.port';
import {
  HOUR,
  NOW,
  ROW_ID,
  claimed,
  harness,
} from '../../../../../../../test/support/auth/email-delivery-poller.spec-support';

describe('EmailDeliveryPoller account closure confirmations', () => {
  it('sends a confirmation without consulting the erased account credentials', async () => {
    const { poller, store, sender, credentials } = harness({
      payload: { email: 'closed@example.com' },
      credential: 'closed',
    });
    store.claimResult = [
      claimed({ kind: 'account_closure_confirmation_email' }),
    ];

    expect(await poller.runOnce()).toMatchObject({ providerAccepted: 1 });
    expect(credentials.checked).toEqual([]);
    expect(sender.sends).toMatchObject([
      {
        idempotencyKey: ROW_ID,
        message: {
          recipient: 'closed@example.com',
          subject: 'Your AIHUB account was closed',
        },
      },
    ]);
  });

  it('does not hand off a confirmation when its window ends during preflight', async () => {
    let now = NOW;
    const terminalFailures: unknown[] = [];
    const { poller, store, sender } = harness({
      payload: { email: 'closed@example.com' },
      now: () => now,
      onTerminalFailure: (failure) => terminalFailures.push(failure),
      dailySendBudget: {
        reserve: async () => {
          now = new Date(NOW.getTime() + 1);
          return { reserved: true };
        },
      },
    });
    store.claimResult = [
      claimed({
        kind: 'account_closure_confirmation_email',
        createdAt: new Date(NOW.getTime() - 24 * HOUR + 1),
      }),
    ];

    expect(await poller.runOnce()).toMatchObject({ failed: 1 });
    expect(sender.sends).toEqual([]);
    expect(terminalFailures).toEqual([
      {
        id: ROW_ID,
        kind: 'account_closure_confirmation_email',
        errorCode: 'delivery_window_expired',
      },
    ]);
  });
});

const PAYLOAD: ApiKeyNearExpiryNotificationPayload = {
  organizationId: 'org_123',
  userAccountId: 'usr_owner',
  apiKeyIds: ['key_a', 'key_b'],
};

function resolvers(
  resolved: Awaited<
    ReturnType<NonNullable<EmailNoticeResolvers['apiKeyNearExpiry']>['resolve']>
  >,
): EmailNoticeResolvers & {
  calls: { payload: unknown; now: Date }[];
} {
  const calls: { payload: unknown; now: Date }[] = [];
  return {
    calls,
    apiKeyNearExpiry: {
      resolve: async (payload, now) => {
        calls.push({ payload, now });
        return resolved;
      },
    },
  };
}

describe('EmailDeliveryPoller near-expiry notices', () => {
  it('sends the notice composed from what the resolver finds at dispatch', async () => {
    const notices = resolvers({
      email: 'owner@example.com',
      organizationId: 'org_123',
      organizationName: 'Resonance',
      apiKeys: [
        {
          id: 'key_b',
          name: 'Batch grader',
          expiresAt: new Date('2026-10-12T00:00:00.000Z'),
        },
      ],
    });
    const { poller, store, sender, credentials } = harness({
      payload: PAYLOAD,
      notices,
    });
    store.claimResult = [claimed({ kind: 'api_key_near_expiry_notification' })];

    const summary = await poller.runOnce();

    expect(summary.providerAccepted).toBe(1);
    expect(notices.calls).toEqual([{ payload: PAYLOAD, now: NOW }]);
    expect(credentials.checked).toEqual([]);
    expect(sender.sends).toHaveLength(1);
    expect(sender.sends[0]?.message.recipient).toBe('owner@example.com');
    expect(sender.sends[0]?.message.text).toContain('Batch grader (key_b)');
    expect(sender.sends[0]?.message.text).not.toContain('key_a');
    expect(sender.sends[0]?.idempotencyKey).toBe(ROW_ID);
  });

  it('cancels the notice as not actionable when nothing is left to tell', async () => {
    const { poller, store, sender } = harness({
      payload: PAYLOAD,
      notices: resolvers(undefined),
    });
    store.claimResult = [claimed({ kind: 'api_key_near_expiry_notification' })];

    await poller.runOnce();

    expect(store.cancelled).toEqual([{ id: ROW_ID, reason: 'not_actionable' }]);
    expect(store.reserved).toEqual([]);
    expect(sender.sends).toEqual([]);
  });

  it('leaves the notice queued in a process with no resolver registered', async () => {
    const { poller, store, sender } = harness({ payload: PAYLOAD });
    store.claimResult = [claimed({ kind: 'api_key_near_expiry_notification' })];

    await poller.runOnce();

    expect(store.cancelled).toEqual([]);
    expect(store.reserved).toEqual([]);
    expect(sender.sends).toEqual([]);
  });

  it('cancels a stale notice only after the notice window, not the credential lifetime', async () => {
    const { poller, store } = harness();

    await poller.runOnce();

    expect(store.staleCutoffs).toEqual([
      {
        createdAtOrBefore: new Date(NOW.getTime() - MAX_CREDENTIAL_LIFETIME_MS),
        kinds: [
          'verification_email',
          'password_reset_email',
          'organization_invite_email',
          'mfa_enabled_notification',
          'mfa_removed_notification',
          'mfa_recovery_codes_regenerated_notification',
          'password_changed_notification',
          'account_closure_confirmation_email',
        ],
      },
      {
        createdAtOrBefore: new Date(
          NOW.getTime() - API_KEY_NEAR_EXPIRY_WINDOW_MS,
        ),
        kinds: ['api_key_near_expiry_notification'],
      },
    ]);
  });
});
