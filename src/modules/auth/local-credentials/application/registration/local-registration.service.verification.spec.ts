import type { InMemoryAuthState } from '@/modules/auth/testing/in-memory/in-memory-auth.state';
import {
  EMAIL,
  NOW,
  issuedToken,
  localAuth,
} from '@/modules/auth/testing/local-credentials.spec-support';

describe('LocalRegistrationService', () => {
  describe('verification password (ADR-0123)', () => {
    const registration = {
      email: EMAIL,
      username: 'person_01',
      password: 'correct horse battery',
    };

    async function registered(requireVerificationPassword: boolean) {
      const context = localAuth({ requireVerificationPassword });
      // The shared fake accepts any password; these tests need it to compare.
      context.hasher.verify = async (password, encodedHash) =>
        encodedHash === `argon2:${password}`;
      await context.registration.register(registration, '203.0.113.7');
      return { ...context, rawToken: issuedToken(context.tokenIssuer.issued) };
    }

    function accountStatus(context: { state: InMemoryAuthState }) {
      return [...context.state.accounts.values()][0]?.status;
    }

    it('marks the token of a registration made while the setting is on', async () => {
      const { state } = await registered(true);

      expect(
        [...state.verificationTokens.values()].map((t) => t.requiresPassword),
      ).toEqual([true]);
    });

    it('marks no token while the setting is off', async () => {
      const { state } = await registered(false);

      expect(
        [...state.verificationTokens.values()].map((t) => t.requiresPassword),
      ).toEqual([false]);
    });

    it('refuses a token that needs the password when none is sent, and verifies with it', async () => {
      const context = await registered(true);

      await expect(
        context.registration.verify(context.rawToken, '203.0.113.7'),
      ).rejects.toMatchObject({ code: 'AUTH_VERIFICATION_PASSWORD_INVALID' });
      expect(accountStatus(context)).toBe('pending_verification');

      await expect(
        context.registration.verify(
          context.rawToken,
          '203.0.113.7',
          undefined,
          registration.password,
        ),
      ).resolves.toBeUndefined();
      expect(accountStatus(context)).toBe('active');
    });

    it('records an admitted verification password failure as login_failed', async () => {
      const context = await registered(true);

      await expect(
        context.registration.verify(
          context.rawToken,
          '203.0.113.7',
          undefined,
          'a wrong password',
        ),
      ).rejects.toMatchObject({ code: 'AUTH_VERIFICATION_PASSWORD_INVALID' });

      expect(context.limiter.calls).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ scope: 'verify_ip' }),
        ]),
      );
      expect(context.securityEvents).toEqual([
        {
          event: 'login_failed',
          userAccountId: [...context.state.accounts.values()][0]?.userId,
          occurredAt: NOW,
        },
      ]);
    });

    it('counts wrong passwords and spends the token on the fifth', async () => {
      const context = await registered(true);

      for (let attempt = 0; attempt < 5; attempt += 1) {
        await expect(
          context.registration.verify(
            context.rawToken,
            '203.0.113.7',
            undefined,
            'a wrong password',
          ),
        ).rejects.toMatchObject({ code: 'AUTH_VERIFICATION_PASSWORD_INVALID' });
      }

      await expect(
        context.registration.verify(
          context.rawToken,
          '203.0.113.7',
          undefined,
          registration.password,
        ),
      ).rejects.toMatchObject({ code: 'AUTH_VERIFICATION_TOKEN_INVALID' });
      expect(accountStatus(context)).toBe('pending_verification');
    });

    it('verifies a token that does not need the password with or without one, but refuses a wrong one', async () => {
      const context = await registered(false);

      await expect(
        context.registration.verify(
          context.rawToken,
          '203.0.113.7',
          undefined,
          'a wrong password',
        ),
      ).rejects.toMatchObject({ code: 'AUTH_VERIFICATION_PASSWORD_INVALID' });
      await expect(
        context.registration.verify(context.rawToken, '203.0.113.7'),
      ).resolves.toBeUndefined();
      expect(accountStatus(context)).toBe('active');
    });

    it('issues a resent token that needs the password while the setting is on', async () => {
      const context = await registered(true);

      await context.registration.resend(EMAIL, '203.0.113.7');

      expect(
        [...context.state.verificationTokens.values()].map((t) => [
          t.consumedReason,
          t.requiresPassword,
        ]),
      ).toEqual([
        ['superseded', true],
        [undefined, true],
      ]);
    });

    it('needs the password of the latest registration after a pending email registers again', async () => {
      const context = await registered(true);
      const firstToken = context.rawToken;
      await context.registration.register(
        {
          ...registration,
          username: 'person_02',
          password: 'second password!',
        },
        '203.0.113.7',
      );
      const secondToken = issuedToken(context.tokenIssuer.issued, 1);

      await expect(
        context.registration.verify(
          firstToken,
          '203.0.113.7',
          undefined,
          registration.password,
        ),
      ).rejects.toMatchObject({ code: 'AUTH_VERIFICATION_TOKEN_INVALID' });
      await expect(
        context.registration.verify(
          secondToken,
          '203.0.113.7',
          undefined,
          registration.password,
        ),
      ).rejects.toMatchObject({ code: 'AUTH_VERIFICATION_PASSWORD_INVALID' });
      await expect(
        context.registration.verify(
          secondToken,
          '203.0.113.7',
          undefined,
          'second password!',
        ),
      ).resolves.toBeUndefined();
    });
  });

  describe('Verification Sign-in', () => {
    const binding = 'b'.repeat(43);

    async function registerBound(context: ReturnType<typeof localAuth>) {
      await context.registration.register(
        {
          email: EMAIL,
          username: 'person_01',
          password: 'correct horse battery',
        },
        '203.0.113.7',
        binding,
      );
      return issuedToken(context.tokenIssuer.issued);
    }

    it('stores only the hash of the Signup Browser Binding', async () => {
      const context = localAuth();
      await registerBound(context);
      await context.registration.resend(EMAIL, '203.0.113.7', binding);
      const resend = issuedToken(context.tokenIssuer.issued, 1);
      await context.registration.verify(resend, '203.0.113.7', binding);

      const stored = [...context.state.verificationTokens.values()];
      expect(stored).toHaveLength(2);
      for (const persisted of stored) {
        expect(persisted.browserBindingHash).toBe(`hash:${binding}`);
      }
      expect(JSON.stringify(stored)).not.toContain(`"${binding}"`);
    });

    it('returns no session when the browser binding does not match', async () => {
      const context = localAuth();
      const token = await registerBound(context);

      await expect(
        context.registration.verify(token, '203.0.113.7'),
      ).resolves.toBeUndefined();
      expect(context.state.refreshTokens.size).toBe(0);
      expect(
        [...context.state.verificationTokens.values()][0]?.signedInAt,
      ).toBeUndefined();
    });

    it('leaves the bound browser its sign-in after another device verifies', async () => {
      const context = localAuth();
      const token = await registerBound(context);

      await expect(
        context.registration.verify(token, '203.0.113.7'),
      ).resolves.toBeUndefined();
      await expect(
        context.registration.verify(token, '203.0.113.7', binding),
      ).resolves.toEqual({
        accessToken: 'jwt-for-usr_in_memory_1',
        expiresIn: 900,
        refreshToken: 'refresh-2',
      });
    });

    it('issues a login-equivalent session once, committed with the claim', async () => {
      const context = localAuth();
      const token = await registerBound(context);

      await expect(
        context.registration.verify(token, '203.0.113.7', binding),
      ).resolves.toEqual({
        accessToken: 'jwt-for-usr_in_memory_1',
        expiresIn: 900,
        refreshToken: 'refresh-1',
      });
      expect([...context.state.refreshTokens.values()]).toEqual([
        expect.objectContaining({ userId: 'usr_in_memory_1' }),
      ]);

      await expect(
        context.registration.verify(token, '203.0.113.7', binding),
      ).resolves.toBeUndefined();
      expect(context.state.refreshTokens.size).toBe(1);
    });
  });
});
