import { EmailDeliveryPoller } from '@/modules/auth/email-delivery/application/poller/email-delivery-poller';
import type {
  ApiKeyNearExpiryNotificationPayload,
  EmailNoticeResolvers,
} from '@/modules/auth/email-delivery/application/ports/email-delivery-request.port';
import {
  type EmailDispatchOptions,
  type EmailMessage,
  type EmailProviderResponse,
  EmailProviderTransportError,
  type EmailSenderPort,
} from '@/modules/auth/email-delivery/application/ports/email-sender.port';
import {
  FakeCredentials,
  FakeEmailProviderOutageCircuit,
  FakeEmailSendRateLimiter,
  FakeStore,
  NOW,
  ROW_ID,
  RecordingSender,
  VERIFICATION_PAYLOAD,
  claimed,
  harness,
  sealed,
} from '../../../../../../../test/support/auth/email-delivery-poller.spec-support';

describe('EmailDeliveryPoller idempotency conflicts (#441)', () => {
  it('defers a concurrent conflict without consuming a delivery attempt', async () => {
    const sender = new RecordingSender();
    sender.response = {
      status: 409,
      retryAfter: undefined,
      idempotencyConflict: 'concurrent',
    };
    const { poller, store } = harness({ sender });
    store.claimResult = [claimed()];

    const summary = await poller.runOnce();

    expect(summary.deferred).toBe(1);
    expect(summary.failed).toBe(0);
    expect(store.unspent).toEqual([
      {
        id: ROW_ID,
        previousAttempts: 0,
        previousAttemptAt: null,
        retryAt: new Date('2026-10-05T12:01:00.000Z'),
      },
    ]);
    expect(store.attempts).toEqual([]);
    expect(store.failed).toEqual([]);
  });

  it('preserves the last remaining attempt after a concurrent conflict', async () => {
    const sender = new RecordingSender();
    sender.response = {
      status: 409,
      retryAfter: undefined,
      idempotencyConflict: 'concurrent',
    };
    const { poller, store } = harness({ sender });
    const previousAttemptAt = new Date('2026-10-05T11:55:00.000Z');
    store.claimResult = [
      claimed({ attempts: 2, lastAttemptAt: previousAttemptAt }),
    ];

    const summary = await poller.runOnce();

    expect(summary.deferred).toBe(1);
    expect(summary.failed).toBe(0);
    expect(store.unspent).toEqual([
      {
        id: ROW_ID,
        previousAttempts: 2,
        previousAttemptAt,
        retryAt: new Date('2026-10-05T12:01:00.000Z'),
      },
    ]);
    expect(store.failed).toEqual([]);
  });

  it.each([
    [undefined, '2026-10-05T12:01:00.000Z'],
    ['invalid', '2026-10-05T12:01:00.000Z'],
    ['0', '2026-10-05T12:01:00.000Z'],
    ['15', '2026-10-05T12:01:00.000Z'],
    ['120', '2026-10-05T12:02:00.000Z'],
    ['Mon, 05 Oct 2026 11:59:00 GMT', '2026-10-05T12:01:00.000Z'],
    ['Mon, 05 Oct 2026 12:00:15 GMT', '2026-10-05T12:01:00.000Z'],
    ['Mon, 05 Oct 2026 12:03:00 GMT', '2026-10-05T12:03:00.000Z'],
  ])(
    'defers a concurrent response with Retry-After %s until %s',
    async (retryAfter, retryAt) => {
      const sender = new RecordingSender();
      sender.response = {
        status: 409,
        retryAfter,
        idempotencyConflict: 'concurrent',
      };
      const { poller, store } = harness({ sender });
      store.claimResult = [claimed()];

      expect((await poller.runOnce()).deferred).toBe(1);
      expect(store.deferredUntil).toEqual([new Date(retryAt)]);
    },
  );

  it('measures each concurrent wait after preflight and keeps the key and capacity charges', async () => {
    let currentMs = NOW.getTime();
    let dailyReservations = 0;
    const sender = new RecordingSender();
    sender.response = {
      status: 409,
      retryAfter: undefined,
      idempotencyConflict: 'concurrent',
    };
    const handoffs: number[] = [];
    const { poller, store, rateLimiter } = harness({
      sender,
      now: () => new Date(currentMs),
      dailySendBudget: {
        reserve: async () => {
          dailyReservations += 1;
          currentMs += 120_000;
          return { reserved: true };
        },
      },
      onFirstProviderHandoff: (handoff) => handoffs.push(handoff.latencyMs),
    });
    store.claimResult = [claimed()];

    expect((await poller.runOnce()).deferred).toBe(1);
    expect(store.deferredUntil[0]).toEqual(
      new Date('2026-10-05T12:03:00.000Z'),
    );
    currentMs += 59_999;
    expect((await poller.runOnce()).claimed).toBe(0);
    currentMs += 1;
    expect((await poller.runOnce()).deferred).toBe(1);
    expect(store.deferredUntil[1]).toEqual(
      new Date('2026-10-05T12:06:00.000Z'),
    );
    currentMs += 60_000;
    sender.response = { status: 202, retryAfter: undefined };
    expect((await poller.runOnce()).providerAccepted).toBe(1);
    expect(store.unspent.map((refund) => refund.previousAttempts)).toEqual([
      0, 0,
    ]);
    expect(sender.sends.map((send) => send.idempotencyKey)).toEqual([
      ROW_ID,
      ROW_ID,
      ROW_ID,
    ]);
    expect(rateLimiter.reservations).toBe(3);
    expect(dailyReservations).toBe(3);
    expect(handoffs).toEqual([120_000]);
  });

  it('retries an outstanding concurrent refund before claiming more email', async () => {
    const sender = new RecordingSender();
    sender.response = {
      status: 409,
      retryAfter: undefined,
      idempotencyConflict: 'concurrent',
    };
    let currentMs = NOW.getTime();
    const { poller, store } = harness({
      sender,
      now: () => new Date(currentMs),
    });
    store.claimResult = [claimed({ attempts: 2 })];
    const release = store.releaseUnspentAttempt.bind(store);
    let failRefund = true;
    store.releaseUnspentAttempt = async (input) => {
      if (failRefund) throw new Error('refund storage unavailable');
      await release(input);
    };

    await poller.runOnce();
    expect(store.unspent).toEqual([]);
    expect(store.failed).toEqual([]);
    failRefund = false;
    currentMs += 1;
    expect((await poller.runOnce()).claimed).toBe(0);
    expect(store.unspent).toHaveLength(1);
    expect(store.unspent[0]?.previousAttempts).toBe(2);
    expect(sender.sends).toHaveLength(1);
  });

  it('fails a changed-payload conflict as payload_changed_suppressed at once and reports it (#2405)', async () => {
    const sender = new RecordingSender();
    sender.response = {
      status: 409,
      retryAfter: undefined,
      idempotencyConflict: 'payload_changed',
    };
    const reported: string[] = [];
    const { poller, store } = harness({
      sender,
      onTerminalFailure: (failure) => reported.push(failure.errorCode),
    });
    store.claimResult = [claimed()];

    const summary = await poller.runOnce();

    expect(summary.failed).toBe(1);
    expect(store.attempts).toEqual([]);
    expect(store.failed).toEqual([
      { id: ROW_ID, errorCode: 'payload_changed_suppressed' },
    ]);
    expect(reported).toEqual(['payload_changed_suppressed']);
  });

  it('fails an unrecognised 409 as payload_changed_suppressed instead of burning provider_rejected attempts (#2405)', async () => {
    const sender = new RecordingSender();
    sender.response = { status: 409, retryAfter: undefined };
    const { poller, store } = harness({ sender });
    store.claimResult = [claimed()];

    const summary = await poller.runOnce();

    expect(summary.failed).toBe(1);
    expect(store.attempts).toEqual([]);
    expect(store.failed).toEqual([
      { id: ROW_ID, errorCode: 'payload_changed_suppressed' },
    ]);
  });
});

/**
 * Resend's documented key behaviour: a key it has accepted is remembered with
 * its payload, a retry under it with the same payload is suppressed, and one
 * with a different payload is answered `409 invalid_idempotent_request`.
 */
class KeyRememberingResend implements EmailSenderPort {
  readonly deliveries: string[] = [];
  loseResponses = 0;
  private readonly payloadByKey = new Map<string, string>();

  async send(
    message: EmailMessage,
    options?: EmailDispatchOptions,
  ): Promise<EmailProviderResponse> {
    const key = options?.idempotencyKey ?? '';
    const payload = JSON.stringify(message);
    const remembered = this.payloadByKey.get(key);
    if (remembered !== undefined) {
      return remembered === payload
        ? { status: 202, retryAfter: undefined }
        : {
            status: 409,
            retryAfter: undefined,
            idempotencyConflict: 'payload_changed',
          };
    }
    this.payloadByKey.set(key, payload);
    this.deliveries.push(payload);
    if (this.loseResponses > 0) {
      this.loseResponses -= 1;
      throw new EmailProviderTransportError();
    }
    return { status: 202, retryAfter: undefined };
  }
}

describe('EmailDeliveryPoller lost acknowledgement across a restart (#441)', () => {
  const PAYLOAD: ApiKeyNearExpiryNotificationPayload = {
    organizationId: 'org_123',
    userAccountId: 'usr_owner',
    apiKeyIds: ['key_a'],
  };

  it('records payload_changed_suppressed when a renamed Organization changes the retried notice', async () => {
    const store = new FakeStore();
    let currentMs = NOW.getTime();
    const now = (): Date => new Date(currentMs);
    let organizationName = 'Resonance';
    const notices: EmailNoticeResolvers = {
      apiKeyNearExpiry: {
        resolve: async () => ({
          email: 'owner@example.com',
          organizationId: 'org_123',
          organizationName,
          apiKeys: [
            { id: 'key_a', name: 'Batch grader', expiresAt: new Date(NOW) },
          ],
        }),
      },
    };
    const resend = new KeyRememberingResend();
    resend.loseResponses = 1;
    const reported: string[] = [];
    // Each poller stands for one process; the store and the provider outlive it.
    const startProcess = (): EmailDeliveryPoller =>
      new EmailDeliveryPoller(
        store,
        new FakeCredentials(),
        sealed(PAYLOAD),
        resend,
        new FakeEmailSendRateLimiter(),
        new FakeEmailProviderOutageCircuit(),
        now,
        { hash: () => 'a'.repeat(64) },
        {
          owner: 'instance-a',
          notices,
          onTerminalFailure: (failure) => reported.push(failure.errorCode),
        },
      );
    store.claimResult = [claimed({ kind: 'api_key_near_expiry_notification' })];

    // The provider accepts the first handoff and the response is lost.
    const first = await startProcess().runOnce();
    expect(first.deferred).toBe(1);
    expect(resend.deliveries).toHaveLength(1);

    // The process restarts, and the notice's live facts change before retry.
    organizationName = 'Resonance Labs';
    currentMs += 60 * 60_000;
    const second = await startProcess().runOnce();

    expect(second.failed).toBe(1);
    expect(resend.deliveries).toHaveLength(1);
    expect(store.accepted).toEqual([]);
    expect(store.failed).toEqual([
      { id: ROW_ID, errorCode: 'payload_changed_suppressed' },
    ]);
    expect(reported).toEqual(['payload_changed_suppressed']);
  });

  interface LiveFacts {
    email: string;
    organizationName: string;
    customerWebBaseUrl: string;
  }

  function lostAckHarness(): {
    store: FakeStore;
    resend: KeyRememberingResend;
    reported: string[];
    live: LiveFacts;
    startProcess: (
      payload: Parameters<typeof sealed>[0],
    ) => EmailDeliveryPoller;
    advanceMs: (ms: number) => void;
  } {
    const store = new FakeStore();
    let currentMs = NOW.getTime();
    const now = (): Date => new Date(currentMs);
    const live: LiveFacts = {
      email: 'owner@example.com',
      organizationName: 'Resonance',
      customerWebBaseUrl: 'https://old.example.com',
    };
    const notices: EmailNoticeResolvers = {
      apiKeyNearExpiry: {
        resolve: async () => ({
          email: live.email,
          organizationId: 'org_123',
          organizationName: live.organizationName,
          apiKeys: [
            { id: 'key_a', name: 'Batch grader', expiresAt: new Date(NOW) },
          ],
        }),
      },
    };
    const resend = new KeyRememberingResend();
    resend.loseResponses = 1;
    const reported: string[] = [];
    const startProcess = (
      payload: Parameters<typeof sealed>[0],
    ): EmailDeliveryPoller =>
      new EmailDeliveryPoller(
        store,
        new FakeCredentials(),
        sealed(payload),
        resend,
        new FakeEmailSendRateLimiter(),
        new FakeEmailProviderOutageCircuit(),
        now,
        { hash: () => 'a'.repeat(64) },
        {
          owner: 'instance-a',
          notices,
          customerWebBaseUrl: live.customerWebBaseUrl,
          onTerminalFailure: (failure) => reported.push(failure.errorCode),
        },
      );
    return {
      store,
      resend,
      reported,
      live,
      startProcess,
      advanceMs: (ms: number) => {
        currentMs += ms;
      },
    };
  }

  it('records payload_changed_suppressed when the account email changes between attempts (near-expiry, #2405)', async () => {
    const { store, resend, reported, live, startProcess, advanceMs } =
      lostAckHarness();
    store.claimResult = [claimed({ kind: 'api_key_near_expiry_notification' })];

    const first = await startProcess(PAYLOAD).runOnce();
    expect(first.deferred).toBe(1);
    expect(resend.deliveries[0]).toContain('owner@example.com');

    live.email = 'new-owner@example.com';
    advanceMs(60 * 60_000);
    const second = await startProcess(PAYLOAD).runOnce();

    expect(second.failed).toBe(1);
    expect(resend.deliveries).toHaveLength(1);
    expect(store.failed).toEqual([
      { id: ROW_ID, errorCode: 'payload_changed_suppressed' },
    ]);
    expect(reported).toEqual(['payload_changed_suppressed']);
  });

  it('records payload_changed_suppressed when the base URL changes between attempts (credential kind, #2405)', async () => {
    const { store, resend, reported, live, startProcess, advanceMs } =
      lostAckHarness();
    store.claimResult = [claimed({ kind: 'verification_email' })];

    const first = await startProcess(VERIFICATION_PAYLOAD).runOnce();
    expect(first.deferred).toBe(1);
    expect(resend.deliveries[0]).toContain('https://old.example.com');

    live.customerWebBaseUrl = 'https://new.example.com';
    advanceMs(60_000);
    const second = await startProcess(VERIFICATION_PAYLOAD).runOnce();

    expect(second.failed).toBe(1);
    expect(resend.deliveries).toHaveLength(1);
    expect(resend.deliveries[0]).toContain('https://old.example.com');
    expect(resend.deliveries[0]).not.toContain('https://new.example.com');
    expect(store.failed).toEqual([
      { id: ROW_ID, errorCode: 'payload_changed_suppressed' },
    ]);
    expect(reported).toEqual(['payload_changed_suppressed']);
  });
});
