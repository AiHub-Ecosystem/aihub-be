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
