import { prefixedIdGenerator } from '@/common/ids/prefixed-id';
import { EnvelopeCipherError } from '@/modules/auth/email-delivery/application/ports/email-delivery-request.port';
import type { PasswordHasherPort } from '@/modules/auth/local-credentials/application/password-hasher.port';
import type { AuthRateLimiterPort } from '@/modules/auth/rate-limit/application/auth-rate-limiter.port';
import type { AuthSecurityEventRecorderPort } from '@/modules/auth/shared/application/auth-security-event.port';
import { InMemoryAuthMfaAdapter } from '@/modules/auth/testing/in-memory/in-memory-auth-mfa.adapter';
import {
  createInMemoryAuthState,
  seedAccount,
} from '@/modules/auth/testing/in-memory/in-memory-auth.state';
import { InMemoryUserAccountAdapter } from '@/modules/auth/testing/in-memory/in-memory-user-account.adapter';
import type { AuthMfaCipherPort } from './auth-mfa-repository.port';
import { AuthMfaService } from './auth-mfa.service';
import { hashMfaRecoveryCode, recoveryCodesVersion } from './mfa-policy';

const USER_ID = 'usr_01J00000000000000000000000';
const EMAIL = 'person@example.com';
const NOW = new Date(59_000);
const RFC_TOTP_SECRET = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
const FACTOR_ID = 'mfa_01J00000000000000000000000';
const OTHER_USER_ID = 'usr_01J00000000000000000000001';
const OTHER_EMAIL = 'other@example.com';

class FakeClock {
  now(): Date {
    return new Date(NOW);
  }
}

class FakeCipher implements AuthMfaCipherPort {
  readonly currentKeyId = 'memory';
  readonly keyIds = ['memory'];
  private readonly failingKeyIds: ReadonlySet<string>;

  constructor(failingKeyIds: readonly string[] = []) {
    this.failingKeyIds = new Set(failingKeyIds);
  }

  encrypt(plaintext: string) {
    return {
      keyId: 'memory',
      ciphertext: `sealed:${Buffer.from(plaintext).toString('base64url')}`,
    };
  }

  decrypt(keyId: string, ciphertext: string): string {
    if (this.failingKeyIds.has(keyId)) {
      throw new EnvelopeCipherError(
        'unknown-key',
        'Auth MFA ciphertext is invalid',
      );
    }
    return Buffer.from(
      ciphertext.slice('sealed:'.length),
      'base64url',
    ).toString();
  }
}

class FakeHasher implements PasswordHasherPort {
  async hash(password: string): Promise<string> {
    return `hash:${password}`;
  }

  needsRehash(): boolean {
    return false;
  }

  async verify(password: string, passwordHash: string): Promise<boolean> {
    return passwordHash === `hash:${password}`;
  }
}

class FakeLimiter implements AuthRateLimiterPort {
  readonly calls: Parameters<AuthRateLimiterPort['consume']>[0][] = [];

  async check() {
    return { allowed: true };
  }

  async consume(input: Parameters<AuthRateLimiterPort['consume']>[0]) {
    this.calls.push(input);
    return { allowed: true };
  }
}

function harness(
  options: {
    readonly cipher?: AuthMfaCipherPort;
    readonly securityEvents?: AuthSecurityEventRecorderPort;
  } = {},
) {
  const state = createInMemoryAuthState();
  seedAccount(state, {
    userId: USER_ID,
    email: EMAIL,
    username: 'person_01',
    passwordHash: 'hash:correct password',
  });
  const limiter = new FakeLimiter();
  const securityEvents = options.securityEvents ?? { record: jest.fn() };
  const service = new AuthMfaService(
    new InMemoryAuthMfaAdapter(state),
    options.cipher ?? new FakeCipher(),
    new InMemoryUserAccountAdapter(state),
    new FakeHasher(),
    limiter,
    prefixedIdGenerator('mfa_'),
    new FakeClock(),
    securityEvents,
  );
  return { service, state, limiter, securityEvents };
}

describe('AuthMfaService', () => {
  it('requires a fresh password to begin enrollment and stores only encrypted secret data', async () => {
    const { service, state } = harness();

    await expect(
      service.beginEnrollment({
        userId: USER_ID,
        password: 'wrong password',
        ip: '192.0.2.1',
      }),
    ).rejects.toMatchObject({ code: 'AUTH_CREDENTIALS_INVALID' });
    expect(state.mfaFactors.size).toBe(0);

    const enrollment = await service.beginEnrollment({
      userId: USER_ID,
      password: 'correct password',
      ip: '192.0.2.1',
    });
    expect(enrollment.secret).toMatch(/^[A-Z2-7]{32}$/u);
    expect(enrollment.otpauthUri).toContain(encodeURIComponent(EMAIL));
    expect(state.mfaFactors.get(USER_ID)).toMatchObject({
      status: 'pending',
    });
    expect(state.mfaFactors.get(USER_ID)?.secret).not.toContain(
      enrollment.secret,
    );
    expect(
      new FakeCipher().decrypt('memory', state.mfaFactors.get(USER_ID)!.secret),
    ).toBe(enrollment.secret);
  });

  it('confirms a pending factor, returns one-time recovery codes, and queues an email-only notice', async () => {
    const { service, state, limiter } = harness();
    state.mfaFactors.set(USER_ID, {
      factorId: FACTOR_ID,
      status: 'pending',
      email: EMAIL,
      secret: new FakeCipher().encrypt(RFC_TOTP_SECRET).ciphertext,
    });

    const codes = await service.confirmEnrollment({
      userId: USER_ID,
      code: '287082',
      ip: '192.0.2.1',
    });

    expect(codes).toHaveLength(8);
    expect(state.mfaFactors.get(USER_ID)?.status).toBe('enabled');
    const storedHashes = state.recoveryCodes.get(USER_ID);
    expect(storedHashes?.size).toBe(8);
    expect([...(storedHashes ?? [])]).not.toContain(codes[0]);
    const request = state.emailDeliveryRequests[0];
    expect(request?.kind).toBe('mfa_enabled_notification');
    expect(request).toMatchObject({
      kind: 'mfa_enabled_notification',
      payload: { email: EMAIL },
      createdAt: NOW,
    });
    expect(limiter.calls).toHaveLength(0);
  });

  it('rejects wrong confirmation codes generically and applies the login failure limits', async () => {
    const { service, state, limiter } = harness();
    state.mfaFactors.set(USER_ID, {
      factorId: FACTOR_ID,
      status: 'pending',
      email: EMAIL,
      secret: new FakeCipher().encrypt(RFC_TOTP_SECRET).ciphertext,
    });

    await expect(
      service.confirmEnrollment({
        userId: USER_ID,
        code: '000000',
        ip: '2001:db8:1234:5678::1',
      }),
    ).rejects.toMatchObject({
      code: 'AUTH_CREDENTIALS_INVALID',
      httpStatus: 401,
    });
    expect(limiter.calls).toHaveLength(3);
    expect(limiter.calls).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          scope: 'login_ip',
          key: '2001:db8:1234:5678::',
        }),
        expect.objectContaining({
          scope: 'auth_argon2_prefix',
          key: '2001:db8:1234::',
        }),
        expect.objectContaining({
          scope: 'login_email',
          key: '["2001:db8:1234:5678::","person@example.com"]',
        }),
      ]),
    );
    expect(state.mfaFactors.get(USER_ID)?.status).toBe('pending');
  });

  it('requires and verifies the enabled factor at login', async () => {
    const { service, state } = harness();
    state.mfaFactors.set(USER_ID, {
      factorId: FACTOR_ID,
      status: 'enabled',
      email: EMAIL,
      secret: new FakeCipher().encrypt(RFC_TOTP_SECRET).ciphertext,
    });

    await expect(service.loginProof(USER_ID, undefined)).resolves.toEqual({
      kind: 'required',
    });
    await expect(service.loginProof(USER_ID, '287082')).resolves.toEqual({
      kind: 'proved',
      proof: { kind: 'totp', factorId: FACTOR_ID, step: 1 },
    });
  });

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
