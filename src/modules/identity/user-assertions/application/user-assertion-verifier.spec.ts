import {
  FakeKeyProvider,
  NOW,
  TestUserAssertionCrypto,
  config,
  rsaFixture,
  token,
  verifier,
} from '../../../../../test/support/identity/user-assertion-verifier.spec-support';
import type { UserAssertionReplayMarkerPort } from './user-assertion-replay-marker.port';
import { UserAssertionVerifier } from './user-assertion-verifier';
import type { ResolvedUserIdentity } from './user-identity-resolver.port';

describe('UserAssertionVerifier', () => {
  it('rejects a repeated assertion and reserves it through the clock-skew window', async () => {
    const fixture = await rsaFixture();
    const reservations: Parameters<
      UserAssertionReplayMarkerPort['reserve']
    >[0][] = [];
    const replayMarkers: UserAssertionReplayMarkerPort = {
      currentTimeSeconds: async () => NOW,
      reserve: async (input) => {
        if (reservations.some((reservation) => reservation.jti === input.jti)) {
          return false;
        }
        reservations.push(input);
        return true;
      },
    };
    const subject = verifier(
      new FakeKeyProvider(fixture.jwks),
      config,
      'production',
      replayMarkers,
    );
    const signedAssertion = await token(fixture.privateKey, {
      expiration: NOW + 100,
      jti: 'single-use-1',
    });
    const input = {
      signedAssertion,
      organizationId: 'org_acme',
    };

    await subject.verify(input);

    await expect(subject.verify(input)).rejects.toMatchObject({
      code: 'INVALID_USER_IDENTITY',
    });
    expect(reservations).toEqual([
      {
        organizationId: 'org_acme',
        environment: 'production',
        jti: 'single-use-1',
        expiresAtSeconds: NOW + 160,
      },
    ]);
  });

  it('rejects a replay after marker expiry when the application clock moved backward', async () => {
    const fixture = await rsaFixture();
    let applicationNow = NOW;
    let redisNow = NOW;
    const expirations = new Map<string, number>();
    const replayMarkers: UserAssertionReplayMarkerPort = {
      currentTimeSeconds: async () => redisNow,
      reserve: async (input) => {
        const expiresAt = expirations.get(input.jti);
        if (expiresAt !== undefined && expiresAt > redisNow) return false;
        expirations.set(input.jti, input.expiresAtSeconds);
        return true;
      },
    };
    const subject = verifier(
      new FakeKeyProvider(fixture.jwks),
      config,
      'production',
      replayMarkers,
      () => applicationNow,
    );
    const signedAssertion = await token(fixture.privateKey, {
      expiration: NOW + 100,
      jti: 'clock-rollback-replay',
    });
    const input = { signedAssertion, organizationId: 'org_acme' };

    await subject.verify(input);
    expect(expirations.get('clock-rollback-replay')).toBe(NOW + 160);

    applicationNow = NOW + 8;
    redisNow = NOW + 10;
    await expect(subject.verify(input)).rejects.toMatchObject({
      code: 'INVALID_USER_IDENTITY',
    });

    applicationNow = NOW + 158;
    redisNow = NOW + 160;

    await expect(subject.verify(input)).rejects.toMatchObject({
      code: 'INVALID_USER_IDENTITY',
    });
  });

  it('fails closed when Redis cannot provide the assertion clock', async () => {
    const fixture = await rsaFixture();
    const reserve = jest.fn();
    const subject = verifier(
      new FakeKeyProvider(fixture.jwks),
      config,
      'production',
      {
        currentTimeSeconds: async () => {
          throw new Error('redis time unavailable');
        },
        reserve,
      },
    );
    const signedAssertion = await token(fixture.privateKey, {
      jti: 'redis-time-unavailable-1',
    });

    await expect(
      subject.verify({ signedAssertion, organizationId: 'org_acme' }),
    ).rejects.toMatchObject({
      code: 'IDENTITY_PROVIDER_UNAVAILABLE',
      retryable: true,
    });
    expect(reserve).not.toHaveBeenCalled();
  });

  it('fails closed when Redis cannot confirm an assertion reservation', async () => {
    const fixture = await rsaFixture();
    const subject = verifier(
      new FakeKeyProvider(fixture.jwks),
      config,
      'production',
      {
        currentTimeSeconds: async () => NOW,
        reserve: async () => {
          throw new Error('redis timeout');
        },
      },
    );
    const signedAssertion = await token(fixture.privateKey, {
      jti: 'redis-unavailable-1',
    });

    await expect(
      subject.verify({
        signedAssertion,
        organizationId: 'org_acme',
      }),
    ).rejects.toMatchObject({
      code: 'IDENTITY_PROVIDER_UNAVAILABLE',
      retryable: true,
    });
  });

  it('verifies a signed assertion and binds the result to the API-key organization', async () => {
    const fixture = await rsaFixture();
    const provider = new FakeKeyProvider(fixture.jwks);
    const assertion = await token(fixture.privateKey, { jti: 'jti-1' });

    await expect(
      verifier(provider).verify({
        signedAssertion: assertion,
        organizationId: 'org_acme',
      }),
    ).resolves.toEqual<ResolvedUserIdentity>({
      userId: 'user_123',
      organizationId: 'org_acme',
      scopes: [],
      mode: 'signed_assertion',
    });
  });

  it('revalidates configuration before reserving an assertion', async () => {
    const fixture = await rsaFixture();
    let reservations = 0;
    const subject = new UserAssertionVerifier(
      new FakeKeyProvider(fixture.jwks),
      new TestUserAssertionCrypto(),
      {
        currentTimeSeconds: async () => NOW,
        reserve: async () => {
          reservations += 1;
          return true;
        },
      },
      () => NOW,
    );
    const assertion = await token(fixture.privateKey, {
      jti: 'stale-configuration-1',
    });

    await expect(
      subject.verify({
        signedAssertion: assertion,
        organizationId: 'org_acme',
        config,
        isConfigurationCurrent: async () => false,
      }),
    ).rejects.toMatchObject({ code: 'INVALID_USER_IDENTITY' });
    expect(reservations).toBe(0);
  });
});
