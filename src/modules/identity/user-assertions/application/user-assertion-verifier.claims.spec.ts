import {
  FakeKeyProvider,
  NOW,
  config,
  rejectedAuthCount,
  rsaFixture,
  token,
  verifier,
} from '../../../../../test/support/identity/user-assertion-verifier.spec-support';

describe('UserAssertionVerifier', () => {
  it.each([
    ['production', 'aihub', 'sandbox'],
    ['sandbox', 'aihub:sandbox', 'production'],
  ] as const)(
    'accepts only the %s audience for that runtime scope',
    async (scope, acceptedAudience, rejectedAudience) => {
      const fixture = await rsaFixture();
      const subject = verifier(
        new FakeKeyProvider(fixture.jwks),
        config,
        scope,
      );

      await expect(
        subject.verify({
          signedAssertion: await token(fixture.privateKey, {
            audience: acceptedAudience,
            jti: 'jti-1',
          }),
          organizationId: 'org_acme',
        }),
      ).resolves.toMatchObject({ mode: 'signed_assertion' });
      await expect(
        subject.verify({
          signedAssertion: await token(fixture.privateKey, {
            audience: rejectedAudience,
            jti: 'jti-2',
          }),
          organizationId: 'org_acme',
        }),
      ).rejects.toMatchObject({ code: 'INVALID_USER_IDENTITY' });
    },
  );

  it.each([
    ['missing jti', {}],
    ['expired', { expiration: NOW - 61, jti: 'jti-1' }],
    [
      'expiry at the exact skew boundary',
      { issuedAt: NOW - 100, expiration: NOW - 60, jti: 'jti-boundary' },
    ],
    ['future iat', { issuedAt: NOW + 60, jti: 'jti-1' }],
    ['exceeds configured ttl', { expiration: NOW + 400, jti: 'jti-1' }],
    ['wrong issuer', { issuer: 'https://other.example', jti: 'jti-1' }],
    ['wrong audience', { audience: 'other', jti: 'jti-1' }],
    ['audience array', { audience: ['aihub', 'other'], jti: 'jti-1' }],
  ])('rejects %s', async (_name, options) => {
    const fixture = await rsaFixture();
    const assertion = await token(fixture.privateKey, options);

    await expect(
      verifier(new FakeKeyProvider(fixture.jwks)).verify({
        signedAssertion: assertion,
        organizationId: 'org_acme',
      }),
    ).rejects.toMatchObject({
      code: 'INVALID_USER_IDENTITY',
      httpStatus: 401,
    });
  });

  it('accepts an expiry one second inside the clock-skew window', async () => {
    const fixture = await rsaFixture();
    const assertion = await token(fixture.privateKey, {
      issuedAt: NOW - 100,
      expiration: NOW - 59,
      jti: 'jti-boundary-accepted',
    });

    await expect(
      verifier(new FakeKeyProvider(fixture.jwks)).verify({
        signedAssertion: assertion,
        organizationId: 'org_acme',
      }),
    ).resolves.toMatchObject({ userId: 'user_123' });
  });

  it('requires a jti and exact claim string shapes after signature verification', async () => {
    const fixture = await rsaFixture();
    const assertion = await token(fixture.privateKey, { jti: 'x'.repeat(257) });

    await expect(
      verifier(new FakeKeyProvider(fixture.jwks)).verify({
        signedAssertion: assertion,
        organizationId: 'org_acme',
      }),
    ).rejects.toMatchObject({ code: 'INVALID_USER_IDENTITY' });
  });

  it('rejects a tampered signature and unsecured algorithm before trusting claims', async () => {
    const before = await rejectedAuthCount();
    const fixture = await rsaFixture();
    const assertion = await token(fixture.privateKey, { jti: 'jti-1' });
    const parts = assertion.split('.');
    const signature = parts[2] ?? '';
    const tamperedSignature = `${signature[0] === 'a' ? 'b' : 'a'}${signature.slice(1)}`;
    const tampered = `${parts[0]}.${parts[1]}.${tamperedSignature}`;

    await expect(
      verifier(new FakeKeyProvider(fixture.jwks)).verify({
        signedAssertion: tampered,
        organizationId: 'org_acme',
      }),
    ).rejects.toMatchObject({ code: 'INVALID_USER_IDENTITY' });

    await expect(
      verifier(new FakeKeyProvider(fixture.jwks)).verify({
        signedAssertion: 'eyJhbGciOiJub25lIn0.e30.',
        organizationId: 'org_acme',
      }),
    ).rejects.toMatchObject({ code: 'INVALID_USER_IDENTITY' });
    expect(await rejectedAuthCount()).toBe(before + 2);
  });

  it('allows a key without kid only when one usable key matches', async () => {
    const fixture = await rsaFixture();
    const assertion = await token(fixture.privateKey, { jti: 'jti-1' });

    await expect(
      verifier(new FakeKeyProvider(fixture.jwks)).verify({
        signedAssertion: assertion,
        organizationId: 'org_acme',
      }),
    ).resolves.toMatchObject({ userId: 'user_123' });
  });
});
