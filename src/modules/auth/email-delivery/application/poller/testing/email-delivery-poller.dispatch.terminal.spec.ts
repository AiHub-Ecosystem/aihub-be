import {
  EmailDeliveryPoller,
  MAX_CREDENTIAL_LIFETIME_MS,
} from '@/modules/auth/email-delivery/application/poller/email-delivery-poller';
import type {
  EmailDeliveryPayload,
  EmailPayloadCipherPort,
} from '@/modules/auth/email-delivery/application/ports/email-delivery-request.port';
import {
  FakeCredentials,
  FakeEmailProviderOutageCircuit,
  FakeEmailSendRateLimiter,
  FakeStore,
  NOW,
  ROW_ID,
  RecordingSender,
  TOKEN_HASH,
  VERIFICATION_PAYLOAD,
  claimed,
  harness,
  sealed,
  unknownKeyVersionCipher,
  unreadableCipher,
} from '../../../../../../../test/support/auth/email-delivery-poller.spec-support';

describe('EmailDeliveryPoller', () => {
  it('fails and erases a request sealed with a key version this instance lacks', async () => {
    const store = new FakeStore();
    const sender = new RecordingSender();
    const failures: unknown[] = [];
    const poller = new EmailDeliveryPoller(
      store,
      new FakeCredentials(),
      unknownKeyVersionCipher(),
      sender,
      new FakeEmailSendRateLimiter(),
      new FakeEmailProviderOutageCircuit(),
      (): Date => NOW,
      { hash: () => TOKEN_HASH },
      {
        owner: 'instance-a',
        onTerminalFailure: (failure) => failures.push(failure),
      },
    );
    store.claimResult = [
      claimed({ payloadCiphertext: 'v2.retired.iv.tag.ciphertext' }),
    ];

    const summary = await poller.runOnce();

    expect(store.cancelled).toEqual([]);
    expect(store.failed).toEqual([
      { id: ROW_ID, errorCode: 'key_unavailable' },
    ]);
    expect(store.unreported[0]).toMatchObject({
      status: 'failed',
      payloadCiphertext: null,
      lastErrorCode: 'key_unavailable',
    });
    expect(store.attempts).toEqual([]);
    expect(sender.sends).toEqual([]);
    expect(failures).toEqual([
      { id: ROW_ID, kind: 'verification_email', errorCode: 'key_unavailable' },
    ]);
    expect(summary).toMatchObject({ failed: 1, cancelled: 0, deferred: 0 });
  });

  it.each([
    [
      'a missing token',
      {
        email: 'person@example.com',
        expiresAt: VERIFICATION_PAYLOAD.expiresAt,
      },
    ],
    ['a non-string email', { ...VERIFICATION_PAYLOAD, email: 42 }],
    ['an empty expiry', { ...VERIFICATION_PAYLOAD, expiresAt: '' }],
    ['a JSON array', []],
  ])(
    'fails a request whose payload has %s, without sending or checking it',
    async (_case, payload) => {
      const { poller, store, credentials, sender } = harness({
        payload: payload as unknown as EmailDeliveryPayload,
      });
      store.claimResult = [claimed()];

      await poller.runOnce();

      // A payload that cannot be sent never will be; reaching the credential
      // check with it is what used to throw before the attempt was reserved and
      // leave the row to be claimed again on every pass.
      expect(store.failed).toEqual([
        { id: ROW_ID, errorCode: 'payload_unreadable' },
      ]);
      expect(store.cancelled).toEqual([]);
      expect(store.reserved).toEqual([]);
      expect(credentials.checked).toEqual([]);
      expect(sender.sends).toEqual([]);
    },
  );

  it('fails an invitation whose payload lacks its organization', async () => {
    const { poller, store, sender } = harness({
      payload: {
        ...VERIFICATION_PAYLOAD,
        role: 'member',
      } as unknown as EmailDeliveryPayload,
    });
    store.claimResult = [
      claimed({ id: 'edr_invite', kind: 'organization_invite_email' }),
    ];

    await poller.runOnce();

    expect(store.failed).toEqual([
      { id: 'edr_invite', errorCode: 'payload_unreadable' },
    ]);
    expect(store.cancelled).toEqual([]);
    expect(sender.sends).toEqual([]);
  });

  it('hands an invitation with a role this release does not know back, reports it, and keeps dispatching the rows around it', async () => {
    const unrecognised: string[] = [];
    const invitation = {
      ...VERIFICATION_PAYLOAD,
      organizationName: 'Resonance',
      role: 'auditor',
    };
    const store = new FakeStore();
    const sender = new RecordingSender();
    const cipher: EmailPayloadCipherPort = {
      encrypt: (): string => 'sealed',
      decrypt: (_envelope, { id }): string =>
        JSON.stringify(id === 'edr_invite' ? invitation : VERIFICATION_PAYLOAD),
    };
    const poller = new EmailDeliveryPoller(
      store,
      new FakeCredentials(),
      cipher,
      sender,
      new FakeEmailSendRateLimiter(),
      new FakeEmailProviderOutageCircuit(),
      (): Date => NOW,
      { hash: () => TOKEN_HASH },
      {
        owner: 'instance-a',
        onUnrecognisedPayload: ({ kind }) => unrecognised.push(kind),
      },
    );
    store.claimResult = [
      claimed({ id: 'edr_invite', kind: 'organization_invite_email' }),
      claimed({ id: 'edr_neighbour' }),
    ];

    const summary = await poller.runOnce();

    expect(store.deferred).toEqual(['edr_invite']);
    expect(store.failed).toEqual([]);
    expect(store.cancelled).toEqual([]);
    expect(store.accepted).toEqual(['edr_neighbour']);
    expect(sender.sends).toHaveLength(1);
    expect(unrecognised).toEqual(['organization_invite_email']);
    expect(summary).toMatchObject({
      providerAccepted: 1,
      deferred: 1,
      failed: 0,
    });
  });

  it('cancels requests older than every credential lifetime before claiming', async () => {
    const { poller, store } = harness();
    store.stale = [claimed({ id: 'edr_stale', status: 'cancelled' })];

    const summary = await poller.runOnce();

    expect(store.staleCutoffs[0]?.createdAtOrBefore).toEqual(
      new Date(NOW.getTime() - MAX_CREDENTIAL_LIFETIME_MS),
    );
    expect(summary.cancelled).toBe(1);
  });

  it('treats the longest credential lifetime as one day', () => {
    // Verification and invitation tokens live 24 hours, password reset one;
    // the stale cutoff must follow the longest, or it would cancel a request
    // whose credential is still valid.
    expect(MAX_CREDENTIAL_LIFETIME_MS).toBe(24 * 60 * 60 * 1000);
  });

  it('fails a request whose payload can no longer be read, so it is reported and not mistaken for a cancellation', async () => {
    const store = new FakeStore();
    const sender = new RecordingSender();
    const poller = new EmailDeliveryPoller(
      store,
      new FakeCredentials(),
      unreadableCipher(),
      sender,
      new FakeEmailSendRateLimiter(),
      new FakeEmailProviderOutageCircuit(),
      (): Date => NOW,
      { hash: () => TOKEN_HASH },
      { owner: 'instance-a' },
    );
    store.claimResult = [claimed()];

    const summary = await poller.runOnce();

    expect(sender.sends).toEqual([]);
    expect(store.failed).toEqual([
      { id: ROW_ID, errorCode: 'payload_unreadable' },
    ]);
    expect(store.cancelled).toEqual([]);
    expect(store.unreported.map(({ id }) => id)).toEqual([ROW_ID]);
    expect(summary).toMatchObject({ failed: 1, cancelled: 0 });
  });

  it('leaves a request alone when the store refuses to move it, and finishes the batch', async () => {
    const store = new FakeStore();
    const sender = new RecordingSender();
    store.markProviderAccepted = async () => {
      throw new Error('store is unavailable');
    };
    const poller = new EmailDeliveryPoller(
      store,
      new FakeCredentials(),
      sealed(VERIFICATION_PAYLOAD),
      sender,
      new FakeEmailSendRateLimiter(),
      new FakeEmailProviderOutageCircuit(),
      (): Date => NOW,
      { hash: () => TOKEN_HASH },
      { owner: 'instance-a' },
    );
    store.claimResult = [claimed()];

    const summary = await poller.runOnce();

    expect(summary).toEqual({
      claimed: 1,
      providerAccepted: 0,
      cancelled: 0,
      failed: 0,
      deferred: 0,
      claimedIds: [ROW_ID],
    });
  });

  it('dispatches nothing when the claim returns no work', async () => {
    const { poller, sender } = harness();

    const summary = await poller.runOnce();

    expect(sender.sends).toEqual([]);
    expect(summary.claimed).toBe(0);
  });
});
