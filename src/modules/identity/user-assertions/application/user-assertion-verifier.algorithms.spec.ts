import type { OrganizationIdentityConfig } from '@/modules/identity/organization-identity-configuration/application/organization-identity-config-repository.port';
import {
  FakeKeyProvider,
  NOW,
  TestUserAssertionCrypto,
  config,
  rsaFixture,
  tamperedSignature,
  token,
  unsignedAssertion,
  verifier,
} from '../../../../../test/support/identity/user-assertion-verifier.spec-support';
import { UserAssertionVerifier } from './user-assertion-verifier';

describe('UserAssertionVerifier', () => {
  it('keeps live cooldowns when the rotation-reload map is full', async () => {
    const oldFixture = await rsaFixture('shared');
    const newFixture = await rsaFixture('shared');
    const provider = new FakeKeyProvider(oldFixture.jwks, newFixture.jwks);
    const subject = verifier(provider);
    const tampered = tamperedSignature(
      await token(oldFixture.privateKey, {
        kid: 'shared',
        jti: 'jti-stale',
      }),
    );
    const organizations = Array.from(
      { length: 257 },
      (_unused, index) => `org_fill_${index}`,
    );

    for (const organizationId of organizations) {
      await expect(
        subject.verify({ signedAssertion: tampered, organizationId }),
      ).rejects.toMatchObject({ code: 'INVALID_USER_IDENTITY' });
    }

    provider.calls.length = 0;
    await expect(
      subject.verify({
        signedAssertion: await token(newFixture.privateKey, {
          kid: 'shared',
          jti: 'jti-after-map-fill',
        }),
        organizationId: organizations[0] ?? '',
      }),
    ).rejects.toMatchObject({ code: 'INVALID_USER_IDENTITY' });
    expect(provider.calls).toEqual([false, false]);
  });

  it('rejects multiple matching keys when kid is absent', async () => {
    const first = await rsaFixture('one');
    const second = await rsaFixture('two');
    const assertion = await token(first.privateKey, { jti: 'jti-1' });
    const provider = new FakeKeyProvider({
      keys: [...first.jwks.keys, ...second.jwks.keys],
    });

    await expect(
      verifier(provider).verify({
        signedAssertion: assertion,
        organizationId: 'org_acme',
      }),
    ).rejects.toMatchObject({ code: 'INVALID_USER_IDENTITY' });
  });

  it('does not accept an algorithm outside the organization allowlist', async () => {
    const fixture = await rsaFixture();
    const assertion = await token(fixture.privateKey, { jti: 'jti-1' });
    const provider = new FakeKeyProvider(fixture.jwks);
    const esOnly: OrganizationIdentityConfig = {
      ...config,
      allowedAlgorithms: ['ES256'],
      publicKeysJwks: null,
    };

    await expect(
      verifier(provider, esOnly).verify({
        signedAssertion: assertion,
        organizationId: 'org_acme',
      }),
    ).rejects.toMatchObject({ code: 'INVALID_USER_IDENTITY' });
    expect(provider.calls).toEqual([]);
  });

  it.each([
    ['an alg other than the token', { alg: 'ES256' }],
    ['a use other than sig', { use: 'enc' }],
    ['key_ops without verify', { key_ops: ['encrypt'] }],
    ['a non-string key_ops entry', { key_ops: ['verify', 7] }],
  ])(
    'refuses a correctly signed assertion whose only key has %s',
    async (_name, override) => {
      const fixture = await rsaFixture();
      const assertion = await token(fixture.privateKey, { jti: 'jti-1' });
      const [key] = fixture.jwks.keys;

      await expect(
        verifier(
          new FakeKeyProvider({ keys: [{ ...key, ...override }] }),
        ).verify({ signedAssertion: assertion, organizationId: 'org_acme' }),
      ).rejects.toMatchObject({ code: 'INVALID_USER_IDENTITY' });
    },
  );

  it('accepts a key that names sig and verify explicitly', async () => {
    const fixture = await rsaFixture();
    const assertion = await token(fixture.privateKey, { jti: 'jti-1' });
    const [key] = fixture.jwks.keys;

    await expect(
      verifier(
        new FakeKeyProvider({
          keys: [{ ...key, use: 'sig', key_ops: ['verify'] }],
        }),
      ).verify({ signedAssertion: assertion, organizationId: 'org_acme' }),
    ).resolves.toMatchObject({ userId: 'user_123' });
  });

  it('does not pass a cached sub-2048-bit RSA key to signature verification', async () => {
    const fixture = await rsaFixture();
    const [key] = fixture.jwks.keys;
    if (key === undefined) throw new Error('the RSA fixture has no key');
    const weakKey = {
      ...key,
      n: Buffer.from(key.n ?? '', 'base64url')
        .subarray(0, 128)
        .toString('base64url'),
    };
    const crypto = new TestUserAssertionCrypto();
    const verify = jest.spyOn(crypto, 'verify');
    const subject = new UserAssertionVerifier(
      new FakeKeyProvider({ keys: [weakKey] }),
      crypto,
      { currentTimeSeconds: async () => NOW, reserve: async () => true },
      () => NOW,
    );

    await expect(
      subject.verify({
        signedAssertion: await token(fixture.privateKey, {
          kid: 'rsa-1',
          jti: 'weak-cached-key',
        }),
        organizationId: 'org_acme',
        config,
      }),
    ).rejects.toMatchObject({ code: 'INVALID_USER_IDENTITY' });
    expect(verify).not.toHaveBeenCalled();
  });

  it('never hands an RSA key to an ES256 verification', async () => {
    const fixture = await rsaFixture();
    const crypto = new TestUserAssertionCrypto();
    const verify = jest.spyOn(crypto, 'verify');
    const subject = new UserAssertionVerifier(
      new FakeKeyProvider(fixture.jwks, fixture.jwks),
      crypto,
      { currentTimeSeconds: async () => NOW, reserve: async () => true },
      () => NOW,
    );

    await expect(
      subject.verify({
        signedAssertion: unsignedAssertion({ alg: 'ES256', kid: 'rsa-1' }),
        organizationId: 'org_acme',
        config: { ...config, allowedAlgorithms: ['RS256', 'ES256'] },
      }),
    ).rejects.toMatchObject({ code: 'INVALID_USER_IDENTITY' });
    expect(verify).not.toHaveBeenCalled();
  });

  it.each([
    ['an empty kid', unsignedAssertion({ alg: 'RS256', kid: '' })],
    ['a numeric kid', unsignedAssertion({ alg: 'RS256', kid: 1 })],
    [
      'more than 32 KiB',
      unsignedAssertion({ alg: 'RS256', pad: 'x'.repeat(32 * 1024) }),
    ],
  ])(
    'refuses an assertion with %s before loading keys',
    async (_name, signedAssertion) => {
      const provider = new FakeKeyProvider({ keys: [] });

      await expect(
        verifier(provider).verify({
          signedAssertion,
          organizationId: 'org_acme',
        }),
      ).rejects.toMatchObject({ code: 'INVALID_USER_IDENTITY' });
      expect(provider.calls).toEqual([]);
    },
  );

  it.each([
    ['an internal space', 'user 123'],
    ['a non-ASCII character', 'học_viên_1'],
    ['257 characters', 'x'.repeat(257)],
  ])(
    'rejects a sub with %s under the End-User ID rule',
    async (_name, subject) => {
      const fixture = await rsaFixture();
      const assertion = await token(fixture.privateKey, {
        subject,
        jti: 'jti-1',
      });

      await expect(
        verifier(new FakeKeyProvider(fixture.jwks)).verify({
          signedAssertion: assertion,
          organizationId: 'org_acme',
        }),
      ).rejects.toMatchObject({
        code: 'INVALID_USER_IDENTITY',
        httpStatus: 401,
      });
    },
  );
});
