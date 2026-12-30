import { recoveryCodesVersion } from '@/modules/auth/mfa/application/mfa-policy';
import {
  EMAIL,
  FACTOR_ID,
  FakeCipher,
  NOW,
  RFC_TOTP_SECRET,
  USER_ID,
  harness,
} from '../../../../../test/support/auth/auth-mfa.service.spec-support';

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
    const { service, state, limiter, repository } = harness();
    const confirmFactor = jest.spyOn(repository, 'confirmFactor');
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

    expect(confirmFactor).toHaveBeenCalledWith(
      expect.objectContaining({ totpStep: 1 }),
    );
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
    expect(limiter.calls).toHaveLength(4);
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
        expect.objectContaining({
          scope: 'login_account',
          key: 'person@example.com',
        }),
      ]),
    );
    expect(state.mfaFactors.get(USER_ID)?.status).toBe('pending');
  });

  it('converges when a confirmation retry lands after the response was lost', async () => {
    const { service, state } = harness();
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

    // The commit succeeded but the response never reached the client.
    await expect(
      service.confirmEnrollment({
        userId: USER_ID,
        code: '287082',
        ip: '192.0.2.1',
      }),
    ).rejects.toMatchObject({
      code: 'AUTH_MFA_ALREADY_ENABLED',
      httpStatus: 409,
    });
    expect(state.mfaFactors.get(USER_ID)?.status).toBe('enabled');
    expect(state.recoveryCodes.get(USER_ID)?.size).toBe(8);
    expect(state.emailDeliveryRequests).toHaveLength(1);
  });

  it('converges for the losing request when two confirmations overlap after their pending reads', async () => {
    const { service, state, repository } = harness();
    state.mfaFactors.set(USER_ID, {
      factorId: FACTOR_ID,
      status: 'pending',
      email: EMAIL,
      secret: new FakeCipher().encrypt(RFC_TOTP_SECRET).ciphertext,
    });
    // Both requests read the pending factor before either one commits.
    const pending = await repository.findPendingFactor(USER_ID);
    jest
      .spyOn(repository, 'findPendingFactor')
      .mockImplementation(async () => pending);

    const outcomes = await Promise.allSettled([
      service.confirmEnrollment({
        userId: USER_ID,
        code: '287082',
        ip: '192.0.2.1',
      }),
      service.confirmEnrollment({
        userId: USER_ID,
        code: '287082',
        ip: '192.0.2.1',
      }),
    ]);

    const confirmed = outcomes.filter(
      (outcome): outcome is PromiseFulfilledResult<readonly string[]> =>
        outcome.status === 'fulfilled',
    );
    const refusals = outcomes.flatMap((outcome) =>
      outcome.status === 'rejected' ? [outcome.reason as unknown] : [],
    );
    expect(confirmed).toHaveLength(1);
    expect(confirmed[0]?.value).toHaveLength(8);
    expect(refusals).toEqual([
      expect.objectContaining({
        code: 'AUTH_MFA_ALREADY_ENABLED',
        httpStatus: 409,
      }),
    ]);
    expect(state.mfaFactors.get(USER_ID)?.status).toBe('enabled');
    expect(state.recoveryCodes.get(USER_ID)?.size).toBe(8);
    expect(state.emailDeliveryRequests).toHaveLength(1);
  });

  it('converges on a regeneration retry that presents the step its own commit consumed', async () => {
    const { service, state } = harness();
    state.mfaFactors.set(USER_ID, {
      factorId: FACTOR_ID,
      status: 'enabled',
      email: EMAIL,
      secret: new FakeCipher().encrypt(RFC_TOTP_SECRET).ciphertext,
    });
    const version = recoveryCodesVersion(FACTOR_ID, 0n);

    const codes = await service.regenerateRecoveryCodes({
      userId: USER_ID,
      password: 'correct password',
      code: '287082',
      version,
      ip: '192.0.2.1',
    });
    expect(codes).toHaveLength(8);

    // Same proof, same version: the replacement already committed.
    await expect(
      service.regenerateRecoveryCodes({
        userId: USER_ID,
        password: 'correct password',
        code: '287082',
        version,
        ip: '192.0.2.1',
      }),
    ).rejects.toMatchObject({
      code: 'AUTH_RECOVERY_CODES_ALREADY_REGENERATED',
      httpStatus: 409,
    });
    expect(state.recoveryCodes.get(USER_ID)?.size).toBe(8);
  });

  it('keeps the stale answer for a superseded set presented with another TOTP step', async () => {
    const { service, state } = harness();
    state.mfaFactors.set(USER_ID, {
      factorId: FACTOR_ID,
      status: 'enabled',
      email: EMAIL,
      secret: new FakeCipher().encrypt(RFC_TOTP_SECRET).ciphertext,
    });
    const version = recoveryCodesVersion(FACTOR_ID, 0n);

    await service.regenerateRecoveryCodes({
      userId: USER_ID,
      password: 'correct password',
      code: '287082',
      version,
      ip: '192.0.2.1',
    });

    await expect(
      service.regenerateRecoveryCodes({
        userId: USER_ID,
        password: 'correct password',
        code: '755224',
        version,
        ip: '192.0.2.1',
      }),
    ).rejects.toMatchObject({
      code: 'AUTH_RECOVERY_CODES_STALE',
      httpStatus: 409,
    });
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
});
