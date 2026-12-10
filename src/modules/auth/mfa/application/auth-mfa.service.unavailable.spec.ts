import {
  EMAIL,
  FACTOR_ID,
  FakeCipher,
  NOW,
  RFC_TOTP_SECRET,
  USER_ID,
  harness,
} from '../../../../../test/support/auth/auth-mfa.service.spec-support';
import { hashMfaRecoveryCode, recoveryCodesVersion } from './mfa-policy';

describe('AuthMfaService', () => {
  describe('when the stored seed cannot be read', () => {
    function unreadableHarness() {
      const record = jest.fn();
      const built = harness({
        cipher: new FakeCipher(['memory']),
        securityEvents: { record },
      });
      built.state.mfaFactors.set(USER_ID, {
        factorId: FACTOR_ID,
        status: 'enabled',
        email: EMAIL,
        secret: new FakeCipher().encrypt(RFC_TOTP_SECRET).ciphertext,
      });
      return { ...built, record };
    }

    it('answers 503 AUTH_MFA_UNAVAILABLE for a TOTP-shaped login without consuming limits', async () => {
      const { service, record, limiter } = unreadableHarness();

      await expect(service.loginProof(USER_ID, '287082')).rejects.toMatchObject(
        {
          code: 'AUTH_MFA_UNAVAILABLE',
          httpStatus: 503,
          retryable: true,
        },
      );
      expect(limiter.calls).toHaveLength(0);
      expect(record).toHaveBeenCalledWith({
        event: 'mfa_seed_unreadable',
        keyId: 'memory',
        failureKind: 'unknown_key',
        occurredAt: NOW,
      });
    });

    it('still proves a Recovery Code and leaves consumption to the session write', async () => {
      const { service, state, record } = unreadableHarness();
      state.recoveryCodes.set(USER_ID, new Set(['a'.repeat(64)]));

      await expect(
        service.loginProof(USER_ID, 'ABCD-EFGH-IJKL-MNOP'),
      ).resolves.toEqual({
        kind: 'proved',
        proof: {
          kind: 'recovery',
          codeHash: hashMfaRecoveryCode('ABCD-EFGH-IJKL-MNOP'),
        },
      });
      expect(record).not.toHaveBeenCalled();
    });

    it('answers 503 AUTH_MFA_UNAVAILABLE when confirming enrollment', async () => {
      const { service, state, record, limiter } = unreadableHarness();
      state.mfaFactors.set(USER_ID, {
        factorId: FACTOR_ID,
        status: 'pending',
        email: EMAIL,
        secret: new FakeCipher().encrypt(RFC_TOTP_SECRET).ciphertext,
      });

      await expect(
        service.confirmEnrollment({
          userId: USER_ID,
          code: '287082',
          ip: '192.0.2.1',
        }),
      ).rejects.toMatchObject({ code: 'AUTH_MFA_UNAVAILABLE' });
      expect(limiter.calls).toHaveLength(0);
      expect(record).toHaveBeenCalledTimes(1);
      expect(state.mfaFactors.get(USER_ID)?.status).toBe('pending');
    });

    it('answers 503 AUTH_MFA_UNAVAILABLE when removing by TOTP, but not by password', async () => {
      const { service, state } = unreadableHarness();

      await expect(
        service.removeFactor({
          userId: USER_ID,
          proof: { code: '287082' },
          ip: '192.0.2.1',
        }),
      ).rejects.toMatchObject({ code: 'AUTH_MFA_UNAVAILABLE' });
      expect(state.mfaFactors.has(USER_ID)).toBe(true);

      await service.removeFactor({
        userId: USER_ID,
        proof: { password: 'correct password' },
        ip: '192.0.2.1',
      });
      expect(state.mfaFactors.has(USER_ID)).toBe(false);
    });

    it('answers 503 AUTH_MFA_UNAVAILABLE when regenerating Recovery Codes', async () => {
      const { service, record } = unreadableHarness();

      await expect(
        service.regenerateRecoveryCodes({
          userId: USER_ID,
          password: 'correct password',
          code: '287082',
          version: recoveryCodesVersion(FACTOR_ID, 0n),
          ip: '192.0.2.1',
        }),
      ).rejects.toMatchObject({ code: 'AUTH_MFA_UNAVAILABLE' });
      expect(record).toHaveBeenCalledTimes(1);
    });
  });
});
