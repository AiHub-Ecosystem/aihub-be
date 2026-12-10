import { prefixedIdGenerator } from '@/common/ids/prefixed-id';
import { InMemoryAuthMfaAdapter } from '@/modules/auth/testing/in-memory/in-memory-auth-mfa.adapter';
import { seedAccount } from '@/modules/auth/testing/in-memory/in-memory-auth.state';
import { InMemoryUserAccountAdapter } from '@/modules/auth/testing/in-memory/in-memory-user-account.adapter';
import {
  EMAIL,
  FACTOR_ID,
  FakeCipher,
  FakeClock,
  FakeHasher,
  NOW,
  OTHER_EMAIL,
  OTHER_USER_ID,
  RFC_TOTP_SECRET,
  USER_ID,
  harness,
} from '../../../../../test/support/auth/auth-mfa.service.spec-support';
import { AuthMfaService } from './auth-mfa.service';

describe('AuthMfaService', () => {
  it('removes the factor only after fresh proof, revokes durable sessions, and queues a notice', async () => {
    const { service, state } = harness();
    state.mfaFactors.set(USER_ID, {
      factorId: FACTOR_ID,
      status: 'enabled',
      email: EMAIL,
      secret: new FakeCipher().encrypt(RFC_TOTP_SECRET).ciphertext,
    });
    state.recoveryCodes.set(USER_ID, new Set(['a'.repeat(64)]));
    state.refreshTokens.set('refresh-hash', {
      tokenId: 'rft_01',
      familyId: 'rfs_01',
      userId: USER_ID,
      expiresAt: new Date(NOW.getTime() + 60_000),
      usedAt: undefined,
      revokedAt: undefined,
    });
    state.webSessions.set('web-hash', {
      sessionId: 'wbs_01',
      userId: USER_ID,
      tokenHash: 'web-hash',
      createdAt: NOW,
      expiresAt: new Date(NOW.getTime() + 60_000),
      lastRenewedAt: NOW,
      revokedAt: undefined,
    });

    await service.removeFactor({
      userId: USER_ID,
      proof: { password: 'correct password' },
      ip: '192.0.2.1',
    });

    expect(state.mfaFactors.has(USER_ID)).toBe(false);
    expect(state.recoveryCodes.has(USER_ID)).toBe(false);
    expect(state.refreshTokens.get('refresh-hash')?.revokedAt).toEqual(NOW);
    expect(state.webSessions.get('web-hash')?.revokedAt).toEqual(NOW);
    expect(state.emailDeliveryRequests[0]?.kind).toBe(
      'mfa_removed_notification',
    );
  });

  describe('when the password proves another account', () => {
    // The account's email is read, then the password is checked against the
    // account that email signs in to. If the address moved to someone else in
    // between, a correct password proves that other account, not this one.
    function reassignedHarness() {
      const built = harness();
      seedAccount(built.state, {
        userId: OTHER_USER_ID,
        email: OTHER_EMAIL,
        passwordHash: 'hash:other password',
      });
      const accounts = new InMemoryUserAccountAdapter(built.state);
      jest.spyOn(accounts, 'findLoginIdentityByUserId').mockResolvedValue({
        userId: USER_ID,
        email: OTHER_EMAIL,
        passwordHash: 'hash:correct password',
        status: 'active',
      });
      const service = new AuthMfaService(
        new InMemoryAuthMfaAdapter(built.state),
        new FakeCipher(),
        accounts,
        new FakeHasher(),
        built.limiter,
        prefixedIdGenerator('mfa_'),
        new FakeClock(),
        { record: jest.fn() },
      );
      return { ...built, service };
    }

    it('refuses to begin enrollment', async () => {
      const { service, state } = reassignedHarness();

      await expect(
        service.beginEnrollment({
          userId: USER_ID,
          password: 'other password',
          ip: '192.0.2.1',
        }),
      ).rejects.toMatchObject({ code: 'AUTH_CREDENTIALS_INVALID' });
      expect(state.mfaFactors.size).toBe(0);
    });

    it('refuses to remove the factor', async () => {
      const { service, state } = reassignedHarness();
      state.mfaFactors.set(USER_ID, {
        factorId: FACTOR_ID,
        status: 'enabled',
        email: EMAIL,
        secret: new FakeCipher().encrypt(RFC_TOTP_SECRET).ciphertext,
      });

      await expect(
        service.removeFactor({
          userId: USER_ID,
          proof: { password: 'other password' },
          ip: '192.0.2.1',
        }),
      ).rejects.toMatchObject({ code: 'AUTH_CREDENTIALS_INVALID' });
      expect(state.mfaFactors.has(USER_ID)).toBe(true);
    });
  });

  it('refuses enrollment for an account that is no longer active', async () => {
    const { service, state } = harness();
    seedAccount(state, {
      userId: USER_ID,
      email: EMAIL,
      passwordHash: 'hash:correct password',
      status: 'disabled',
    });

    await expect(
      service.beginEnrollment({
        userId: USER_ID,
        password: 'correct password',
        ip: '192.0.2.1',
      }),
    ).rejects.toMatchObject({ code: 'AUTH_CREDENTIALS_INVALID' });
    expect(state.mfaFactors.size).toBe(0);
  });
});
