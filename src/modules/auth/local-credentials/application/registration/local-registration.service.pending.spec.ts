import {
  EMAIL,
  issuedVerificationExpiresAt,
  localAuth,
} from '@/modules/auth/testing/local-credentials.spec-support';

describe('LocalRegistrationService', () => {
  describe('registering again on a pending email', () => {
    const first = {
      email: 'person@example.com',
      username: 'person_01',
      password: 'first password value',
    };
    const second = {
      email: 'person@example.com',
      username: 'person_02',
      password: 'second password value',
    };

    it('replaces the pending credential and username and supersedes the open token', async () => {
      const { registration, state, tokenIssuer } = localAuth();
      await registration.register(first, '203.0.113.7');

      await registration.register(second, '203.0.113.7');

      expect([...state.accounts.values()]).toEqual([
        expect.objectContaining({
          email: 'person@example.com',
          username: 'person_02',
          status: 'pending_verification',
          passwordHash: 'argon2:second password value',
        }),
      ]);
      expect([...state.verificationTokens.entries()]).toEqual([
        [
          tokenIssuer.hash('opaque-token-1'),
          expect.objectContaining({ consumedReason: 'superseded' }),
        ],
        [
          tokenIssuer.hash('opaque-token-2'),
          expect.objectContaining({ consumedReason: undefined }),
        ],
      ]);
      expect(state.emailDeliveryRequests).toHaveLength(2);
    });

    it('answers exactly as it does for an email nobody has registered', async () => {
      const fresh = localAuth();
      const replaced = localAuth();
      await replaced.registration.register(first, '203.0.113.7');

      const answerForNewEmail = await fresh.registration.register(
        second,
        '203.0.113.8',
      );
      const answerForPendingEmail = await replaced.registration.register(
        second,
        '203.0.113.7',
      );

      expect(answerForPendingEmail).toEqual(answerForNewEmail);
    });

    it('leaves the pending account unchanged when the new username is held by another account', async () => {
      const { registration, state } = localAuth();
      await registration.register(first, '203.0.113.7');
      await registration.register(
        { ...first, email: 'other@example.com', username: 'person_02' },
        '203.0.113.7',
      );

      await expect(
        registration.register(second, '203.0.113.7'),
      ).rejects.toMatchObject({ code: 'AUTH_IDENTITY_UNAVAILABLE' });

      expect(
        [...state.accounts.values()].find(
          (account) => account.email === 'person@example.com',
        ),
      ).toMatchObject({
        username: 'person_01',
        passwordHash: 'argon2:first password value',
      });
    });
  });

  it('returns a generic resend result for unknown addresses', async () => {
    const { registration, state } = localAuth();

    await expect(
      registration.resend('nobody@example.com', '203.0.113.7'),
    ).resolves.toBe(undefined);
    expect(state.verificationTokens.size).toBe(0);
    expect(state.emailDeliveryRequests).toHaveLength(0);
  });

  it('queues the replacement verification email with the rotation', async () => {
    const { registration, state, tokenIssuer } = localAuth();
    await registration.register(
      {
        email: EMAIL,
        username: 'person_01',
        password: 'correct horse battery',
      },
      '203.0.113.7',
    );

    await expect(
      registration.resend(' Person@Example.com ', '203.0.113.7'),
    ).resolves.toBe(undefined);

    expect(state.emailDeliveryRequests).toHaveLength(2);
    const resend = state.emailDeliveryRequests[1];
    expect(resend?.kind).toBe('verification_email');
    expect(resend?.payload).toEqual({
      email: EMAIL,
      token: 'opaque-token-2',
      expiresAt: issuedVerificationExpiresAt(tokenIssuer, 1),
    });
    // The superseded token and the fresh request commit as one unit.
    expect(
      [...state.verificationTokens.values()].map(
        (token) => token.consumedReason,
      ),
    ).toEqual(['superseded', undefined]);
  });

  it('uses one generic invalid result for an unknown verification token', async () => {
    const { registration } = localAuth();

    await expect(
      registration.verify('bad-token', '203.0.113.7'),
    ).rejects.toMatchObject({
      code: 'AUTH_VERIFICATION_TOKEN_INVALID',
    });
  });
});
