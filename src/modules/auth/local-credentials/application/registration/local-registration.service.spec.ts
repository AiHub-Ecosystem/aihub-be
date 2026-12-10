import {
  EMAIL,
  NOW,
  backlogged,
  issuedVerificationExpiresAt,
  localAuth,
  refusal,
} from '@/modules/auth/testing/local-credentials.spec-support';

describe('LocalRegistrationService', () => {
  describe('email outbox backpressure', () => {
    it('counts a valid attempt before backpressure refuses account and email writes', async () => {
      const { registration, state, limiter, refusals, registrationAttempts } =
        localAuth(backlogged);

      const error = await refusal(
        registration.register(
          { email: EMAIL, username: 'person_01', password: 'exact password' },
          '203.0.113.7',
        ),
      );

      expect(error).toMatchObject({
        code: 'EMAIL_DELIVERY_BACKLOGGED',
        httpStatus: 503,
        retryable: true,
      });
      expect(error.retryAfterMs).toBeGreaterThan(0);
      expect(limiter.calls).toEqual([]);
      expect(registrationAttempts).toEqual([
        { email: 'person@example.com', now: NOW },
      ]);
      expect(state.accounts.size).toBe(0);
      expect(state.verificationTokens.size).toBe(0);
      expect(state.emailDeliveryRequests).toEqual([]);
      expect(refusals).toEqual(['verification_email']);
    });

    it('refuses a verification resend the same way, without spending its limits', async () => {
      const { registration, state, limiter, refusals } = localAuth(backlogged);

      await expect(
        refusal(registration.resend(EMAIL, '203.0.113.7')),
      ).resolves.toMatchObject({ code: 'EMAIL_DELIVERY_BACKLOGGED' });

      expect(limiter.calls).toEqual([]);
      expect(state.emailDeliveryRequests).toEqual([]);
      expect(refusals).toEqual(['verification_email']);
    });

    it('proceeds as before when the queue age cannot be read', async () => {
      const { registration, state, limiter, refusals } = localAuth({
        queueAge: async () => {
          throw new Error('database down');
        },
      });

      await registration.register(
        { email: EMAIL, username: 'person_01', password: 'exact password' },
        '203.0.113.7',
      );

      expect(state.emailDeliveryRequests).toHaveLength(1);
      expect(limiter.calls).toHaveLength(3);
      expect(refusals).toEqual([]);
    });

    it('does not ask about the queue for an invalid request', async () => {
      const { registration, queueAges, registrationAttempts } =
        localAuth(backlogged);

      await expect(
        registration.register(
          { email: 'not an email', username: 'person_01', password: 'x' },
          '203.0.113.7',
        ),
      ).rejects.toMatchObject({ code: 'INVALID_REQUEST' });

      expect(queueAges).toEqual([]);
      expect(registrationAttempts).toEqual([]);
    });
  });

  it('registers a canonical pending account and queues its verification email', async () => {
    const { registration, state, limiter, tokenIssuer } = localAuth();

    await expect(
      registration.register(
        {
          email: ' Person@Example.com ',
          username: ' Person_01 ',
          password: '  exact password  ',
        },
        '203.0.113.7',
      ),
    ).resolves.toEqual({
      email: 'person@example.com',
      username: 'person_01',
      status: 'pending_verification',
      emailDeliveryStatus: 'queued',
    });
    expect([...state.accounts.values()]).toEqual([
      expect.objectContaining({
        email: 'person@example.com',
        username: 'person_01',
        status: 'pending_verification',
        passwordHash: 'argon2:  exact password  ',
      }),
    ]);
    expect([...state.verificationTokens.keys()]).toEqual([
      tokenIssuer.hash('opaque-token-1'),
    ]);
    // One durable handoff, carrying the opaque token and nothing else.
    expect(state.emailDeliveryRequests).toHaveLength(1);
    const request = state.emailDeliveryRequests[0];
    expect(request).toMatchObject({
      kind: 'verification_email',
      createdAt: NOW,
    });
    expect(request?.payload).toEqual({
      email: 'person@example.com',
      token: 'opaque-token-1',
      expiresAt: issuedVerificationExpiresAt(tokenIssuer),
    });
    expect(limiter.calls).toHaveLength(3);
  });

  it('reports an active account or a username held by another account as the one generic identity conflict', async () => {
    const { registration, state } = localAuth();
    const input = {
      email: 'person@example.com',
      username: 'person_01',
      password: 'correct horse battery',
    };
    await registration.register(input, '203.0.113.7');
    const [account] = [...state.accounts.values()];
    if (account === undefined) throw new Error('no account was registered');
    account.status = 'active';

    await expect(
      registration.register(input, '203.0.113.7'),
    ).rejects.toMatchObject({
      code: 'AUTH_IDENTITY_UNAVAILABLE',
      httpStatus: 409,
    });
    await expect(
      registration.register(
        { ...input, email: 'other@example.com' },
        '203.0.113.7',
      ),
    ).rejects.toMatchObject({
      code: 'AUTH_IDENTITY_UNAVAILABLE',
      httpStatus: 409,
    });
    expect(state.accounts.size).toBe(1);
    expect(state.emailDeliveryRequests).toHaveLength(1);
  });

  describe('one address has one form (#394)', () => {
    const input = { username: 'person_01', password: 'correct horse battery' };

    it('treats the Unicode and punycode spellings of one domain as one account', async () => {
      const { registration, state } = localAuth();
      await registration.register(
        { ...input, email: 'user@bücher.de' },
        '203.0.113.7',
      );
      const [account] = [...state.accounts.values()];
      if (account === undefined) throw new Error('no account was registered');
      account.status = 'active';

      await expect(
        registration.register(
          { ...input, username: 'person_02', email: 'USER@xn--bcher-kva.de' },
          '203.0.113.7',
        ),
      ).rejects.toMatchObject({ code: 'AUTH_IDENTITY_UNAVAILABLE' });
      expect(
        [...state.accounts.values()].map((stored) => stored.email),
      ).toEqual(['user@xn--bcher-kva.de']);
    });

    it('refuses a look-alike address on every email route with the same validation error', async () => {
      const { registration, recovery, state, limiter, queueAges } = localAuth();
      const lookAlike = 'user@аpple.com';

      await expect(
        registration.register({ ...input, email: lookAlike }, '203.0.113.7'),
      ).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
      await expect(
        registration.resend(lookAlike, '203.0.113.7'),
      ).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
      await expect(
        recovery.forgotPassword({ email: lookAlike }, '203.0.113.7'),
      ).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
      expect(limiter.calls).toEqual([]);
      expect(queueAges).toEqual([]);
      expect(state.accounts.size).toBe(0);
    });
  });
});
