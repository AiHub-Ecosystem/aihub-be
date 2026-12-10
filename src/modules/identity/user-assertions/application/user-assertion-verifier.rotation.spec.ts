import { AppError } from '@/common/errors/app-error';
import { identityProviderUnavailable } from '@/modules/identity/shared/application/user-identity-errors';
import {
  FakeKeyProvider,
  rsaFixture,
  tamperedSignature,
  token,
  verifier,
} from '../../../../../test/support/identity/user-assertion-verifier.spec-support';
import type { JwksKeyProviderPort } from './jwks-key-provider.port';

describe('UserAssertionVerifier', () => {
  it('refreshes once for an unknown kid and then verifies the rotated key', async () => {
    const oldFixture = await rsaFixture('old');
    const newFixture = await rsaFixture('new');
    const assertion = await token(newFixture.privateKey, {
      kid: 'new',
      jti: 'jti-rotation',
    });
    const provider = new FakeKeyProvider(oldFixture.jwks, newFixture.jwks);

    await expect(
      verifier(provider).verify({
        signedAssertion: assertion,
        organizationId: 'org_acme',
      }),
    ).resolves.toMatchObject({ userId: 'user_123' });
    expect(provider.calls).toEqual([false, true]);
  });

  it('does not force a second reload when the unknown-kid refresh key still fails', async () => {
    const oldFixture = await rsaFixture('old');
    const newFixture = await rsaFixture('new');
    const assertion = await token(oldFixture.privateKey, {
      kid: 'new',
      jti: 'jti-rotation-forged',
    });
    const provider = new FakeKeyProvider(oldFixture.jwks, newFixture.jwks);

    await expect(
      verifier(provider).verify({
        signedAssertion: assertion,
        organizationId: 'org_acme',
      }),
    ).rejects.toMatchObject({ code: 'INVALID_USER_IDENTITY' });
    expect(provider.calls).toEqual([false, true]);
  });

  it('refreshes once when the key material rotated under the same kid', async () => {
    const oldFixture = await rsaFixture('shared');
    const newFixture = await rsaFixture('shared');
    const assertion = await token(newFixture.privateKey, {
      kid: 'shared',
      jti: 'jti-same-kid-rotation',
    });
    const provider = new FakeKeyProvider(oldFixture.jwks, newFixture.jwks);

    await expect(
      verifier(provider).verify({
        signedAssertion: assertion,
        organizationId: 'org_acme',
      }),
    ).resolves.toMatchObject({ userId: 'user_123' });
    expect(provider.calls).toEqual([false, true]);
  });

  it('refreshes once for a same-kid assertion that still fails, not again inside the cooldown', async () => {
    const oldFixture = await rsaFixture('shared');
    const newFixture = await rsaFixture('shared');
    const assertion = await token(oldFixture.privateKey, {
      kid: 'shared',
      jti: 'jti-same-kid-stale',
    });
    const parts = assertion.split('.');
    const signature = parts[2] ?? '';
    const tampered = `${parts[0]}.${parts[1]}.${
      signature[0] === 'a' ? 'b' : 'a'
    }${signature.slice(1)}`;
    const provider = new FakeKeyProvider(oldFixture.jwks, newFixture.jwks);
    const subject = verifier(provider);

    for (const _attempt of [1, 2]) {
      await expect(
        subject.verify({
          signedAssertion: tampered,
          organizationId: 'org_acme',
        }),
      ).rejects.toMatchObject({ code: 'INVALID_USER_IDENTITY' });
    }
    // The second attempt re-reads the cache but does not force a fetch.
    expect(provider.calls).toEqual([false, true, false, false]);
  });

  it('reads the cache a peer refreshed while its own cooldown blocks a reload', async () => {
    const oldFixture = await rsaFixture('shared');
    const newFixture = await rsaFixture('shared');
    const stale = oldFixture.jwks;
    const snapshots = [stale, newFixture.jwks, stale, newFixture.jwks];
    const calls: boolean[] = [];
    const provider: JwksKeyProviderPort = {
      resolve: (input) => {
        calls.push(input.forceRefresh === true);
        return Promise.resolve(snapshots.shift() ?? newFixture.jwks);
      },
      validateRemote: () => Promise.resolve({ keys: [] }),
    };
    const subject = verifier(provider);
    const warmup = await token(oldFixture.privateKey, {
      kid: 'shared',
      jti: 'jti-warmup',
    });
    const [header, payload, signature = ''] = warmup.split('.');
    const tampered = `${header}.${payload}.${
      signature[0] === 'a' ? 'b' : 'a'
    }${signature.slice(1)}`;

    await expect(
      subject.verify({ signedAssertion: tampered, organizationId: 'org_acme' }),
    ).rejects.toMatchObject({ code: 'INVALID_USER_IDENTITY' });

    await expect(
      subject.verify({
        signedAssertion: await token(newFixture.privateKey, {
          kid: 'shared',
          jti: 'jti-after-peer-refresh',
        }),
        organizationId: 'org_acme',
      }),
    ).resolves.toMatchObject({ userId: 'user_123' });
    expect(calls).toEqual([false, true, false, false]);
  });

  it('keeps a failed rotation reload retryable and reloads again once the provider recovers', async () => {
    const oldFixture = await rsaFixture('shared');
    const newFixture = await rsaFixture('shared');
    let down = true;
    const calls: boolean[] = [];
    const provider: JwksKeyProviderPort = {
      resolve: (input) => {
        const forced = input.forceRefresh === true;
        calls.push(forced);
        if (forced && input.rejectOnRefreshFailure === true && down) {
          return Promise.reject(identityProviderUnavailable());
        }
        return Promise.resolve(forced ? newFixture.jwks : oldFixture.jwks);
      },
      validateRemote: () => Promise.resolve({ keys: [] }),
    };
    const subject = verifier(provider);

    await expect(
      subject.verify({
        signedAssertion: await token(newFixture.privateKey, {
          kid: 'shared',
          jti: 'jti-reload-outage',
        }),
        organizationId: 'org_acme',
      }),
    ).rejects.toMatchObject({
      code: 'IDENTITY_PROVIDER_UNAVAILABLE',
      retryable: true,
    });

    // The failed reload must not hold the cooldown: the next request reloads
    // and accepts the rotated key.
    down = false;
    await expect(
      subject.verify({
        signedAssertion: await token(newFixture.privateKey, {
          kid: 'shared',
          jti: 'jti-reload-recovered',
        }),
        organizationId: 'org_acme',
      }),
    ).resolves.toMatchObject({ userId: 'user_123' });
    expect(calls).toEqual([false, true, false, true]);
  });

  it('answers an unreachable JWKS source with no usable cache as a retryable IDENTITY_PROVIDER_UNAVAILABLE', async () => {
    const fixture = await rsaFixture();
    // What JwksKeyProvider throws when the source is down and no fresh or
    // stale keys remain (jwks-key-provider.spec.ts).
    const sourceDown = new AppError({
      code: 'IDENTITY_JWKS_SOURCE_UNAVAILABLE',
      message: 'JWKS source is unavailable',
      retryable: true,
    });
    const subject = verifier({
      resolve: () => Promise.reject(sourceDown),
      validateRemote: () => Promise.resolve({ keys: [] }),
    });

    await expect(
      subject.verify({
        signedAssertion: await token(fixture.privateKey, {
          jti: 'jti-source-down',
        }),
        organizationId: 'org_acme',
      }),
    ).rejects.toMatchObject({
      code: 'IDENTITY_PROVIDER_UNAVAILABLE',
      httpStatus: 503,
      retryable: true,
    });
  });

  it('allows an untracked Organization its first rotation reload when every cooldown is live', async () => {
    const oldFixture = await rsaFixture('shared');
    const newFixture = await rsaFixture('shared');
    const provider = new FakeKeyProvider(oldFixture.jwks, newFixture.jwks);
    const subject = verifier(provider);
    const tampered = tamperedSignature(
      await token(oldFixture.privateKey, {
        kid: 'shared',
        jti: 'jti-fill',
      }),
    );

    for (const index of Array.from({ length: 256 }, (_unused, i) => i)) {
      await expect(
        subject.verify({
          signedAssertion: tampered,
          organizationId: 'org_fill_' + index,
        }),
      ).rejects.toMatchObject({ code: 'INVALID_USER_IDENTITY' });
    }

    provider.calls.length = 0;
    await expect(
      subject.verify({
        signedAssertion: await token(newFixture.privateKey, {
          kid: 'shared',
          jti: 'jti-overflow-first',
        }),
        organizationId: 'org_late',
      }),
    ).resolves.toMatchObject({ userId: 'user_123' });
    expect(provider.calls).toEqual([false, true]);

    // The overflow admission is one per cooldown window, so the next untracked
    // Organization re-reads the cache without forcing another fetch.
    provider.calls.length = 0;
    await expect(
      subject.verify({
        signedAssertion: await token(newFixture.privateKey, {
          kid: 'shared',
          jti: 'jti-overflow-second',
        }),
        organizationId: 'org_later',
      }),
    ).rejects.toMatchObject({ code: 'INVALID_USER_IDENTITY' });
    expect(provider.calls).toEqual([false, false]);
  });
});
