import { decodeJwt } from 'jose';
import { ulid } from 'ulid';

import type { UserAccessTokenIssuerPort } from '@/modules/auth/web-sessions/application/access-token/user-access-token.port';
import { PostgresRefreshSessionRepository } from '@/modules/auth/web-sessions/infrastructure/postgres-refresh-session.repository';
import {
  BINDING,
  CHANGED_AT,
  NOW,
  type PasswordChangeVerificationFixture,
  installPasswordChangeVerificationLifecycle,
} from './password-change-verification.fixture';

let fixture: PasswordChangeVerificationFixture;

installPasswordChangeVerificationLifecycle((created) => {
  fixture = created;
});

async function expectOneRefreshTokenAndWebSession(): Promise<void> {
  expect(
    await fixture.client.orm.public.RefreshToken.aggregate((aggregate) => ({
      count: aggregate.count(),
    })).then(({ count }) => count),
  ).toBe(1);
  expect(
    await fixture.client.orm.public.WebSession.aggregate((aggregate) => ({
      count: aggregate.count(),
    })).then(({ count }) => count),
  ).toBe(1);
}

describe.each(['browser', 'bff'] as const)(
  '%s verification across password change',
  (flow) => {
    const verify = (
      token: string,
      binding: string | undefined = BINDING,
      requirePassword = false,
    ) =>
      flow === 'browser'
        ? fixture
            .browser(undefined, requirePassword)
            .verify(token, '127.0.0.1', binding)
        : fixture.bff().createWebSessionFromVerification({
            token,
            browserBinding: binding,
          });

    it.each([true, false])(
      'acknowledges without credentials after containment (registration-password enforcement: %s)',
      async (requiresPassword) => {
        const target = await fixture.seed(requiresPassword);
        await fixture.changes.changePassword(fixture.changeInput(target));
        await expect(
          verify(target.token.raw, BINDING, requiresPassword),
        ).resolves.toBeUndefined();
        await expect(
          verify(target.token.raw, BINDING, requiresPassword),
        ).resolves.toBeUndefined();
        await expectOneRefreshTokenAndWebSession();
        const notice =
          await fixture.client.orm.public.EmailDeliveryRequest.firstOrThrow();
        expect(notice.kind).toBe('password_changed_notification');
        expect(notice.payloadCiphertext).not.toBeNull();
        if (notice.payloadCiphertext === null)
          throw new Error('notice payload missing');
        expect(
          JSON.parse(
            fixture.cipher.decrypt(notice.payloadCiphertext, {
              id: notice.id,
              kind: 'password_changed_notification',
            }),
          ),
        ).toEqual({ email: target.email });
      },
    );

    it.each([true, false])(
      'keeps ordinary deferred sign-in outside containment (registration-password enforcement: %s)',
      async (requiresPassword) => {
        const target = await fixture.seed(requiresPassword);
        const result = await verify(
          target.token.raw,
          BINDING,
          requiresPassword,
        );
        expect(result).toBeDefined();
        expect(
          await fixture.client.orm.public.RefreshToken.where({
            revokedAt: null,
          })
            .aggregate((aggregate) => ({ count: aggregate.count() }))
            .then(({ count }) => count),
        ).toBe(flow === 'browser' ? 2 : 1);
        expect(
          await fixture.client.orm.public.WebSession.where({ revokedAt: null })
            .aggregate((aggregate) => ({ count: aggregate.count() }))
            .then(({ count }) => count),
        ).toBe(flow === 'bff' ? 2 : 1);
        await expect(
          verify(target.token.raw, BINDING, requiresPassword),
        ).resolves.toBeUndefined();
      },
    );

    describe.each([false, true])('password changed: %s', (changed) => {
      it.each([
        'missing binding',
        'mismatched binding',
        'claimed token',
        'enabled MFA',
        'expired token',
      ] as const)('preserves the control for %s', async (control) => {
        const target = await fixture.seed();
        if (control === 'claimed token') {
          await fixture.client.orm.public.EmailVerificationToken.where({
            id: target.token.id,
          }).updateFirst({ signedInAt: NOW });
        }
        if (control === 'expired token') {
          await fixture.client.orm.public.EmailVerificationToken.where({
            id: target.token.id,
          }).updateFirst({ expiresAt: CHANGED_AT });
        }
        if (control === 'enabled MFA') {
          await fixture.pool.query(
            `INSERT INTO user_mfa_factors (factor_id, user_account_id, secret_key_id, secret_ciphertext, status, created_at, updated_at)
           VALUES ($1, $2, 'test-key', 'ciphertext', 'enabled', $3, $3)`,
            [`mfa_${ulid()}`, target.userId, NOW],
          );
        }
        if (changed)
          await fixture.changes.changePassword(fixture.changeInput(target));
        const binding =
          control === 'missing binding'
            ? undefined
            : control === 'mismatched binding'
              ? 'c'.repeat(43)
              : BINDING;
        const attempt =
          flow === 'browser'
            ? fixture.browser().verify(target.token.raw, '127.0.0.1', binding)
            : fixture.bff().createWebSessionFromVerification({
                token: target.token.raw,
                browserBinding: binding,
              });
        const [outcome] = await Promise.allSettled([attempt]);
        expect(outcome).toMatchObject(
          control === 'expired token'
            ? {
                status: 'rejected',
                reason: { code: 'AUTH_VERIFICATION_TOKEN_INVALID' },
              }
            : { status: 'fulfilled', value: undefined },
        );
        await expectOneRefreshTokenAndWebSession();
      });
    });
  },
);

describe('verification that commits before password change', () => {
  it('may issue a fresh JWT afterwards, bounded from issuance and without renewable access', async () => {
    const target = await fixture.seed();
    fixture.clock.value = NOW;
    let enter = () => {};
    let release = () => {};
    const entered = new Promise<void>((resolve) => {
      enter = resolve;
    });
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    const issuer: UserAccessTokenIssuerPort = {
      issue: async (...args) => {
        enter();
        await released;
        return fixture.accessTokens.issue(...args);
      },
    };
    const verifying = fixture
      .browser(issuer)
      .verify(target.token.raw, '127.0.0.1', BINDING);
    try {
      await Promise.race([
        entered,
        verifying.then(() => {
          throw new Error('verification returned before JWT issuance');
        }),
      ]);
      fixture.clock.value = CHANGED_AT;
      await fixture.changes.changePassword(fixture.changeInput(target));
      const late = new Date(CHANGED_AT.getTime() + 5_000);
      fixture.clock.value = late;
      release();
      const response = await verifying;
      expect(response).toMatchObject({ expiresIn: 900 });
      if (response === undefined)
        throw new Error('expected Verification Sign-in response');
      const claims = decodeJwt(response.accessToken);
      expect(claims.iat).toBe(late.getTime() / 1000);
      expect(claims.exp).toBe(late.getTime() / 1000 + 900);
      await expect(
        fixture.verifyAccessToken(response.accessToken),
      ).resolves.toMatchObject({ userId: target.userId });
      const token = await fixture.client.orm.public.RefreshToken.where((f) =>
        f.tokenHash.eq(fixture.refreshTokens.hash(response.refreshToken)),
      ).firstOrThrow();
      await expect(
        new PostgresRefreshSessionRepository(fixture.client).rotateRefreshToken(
          {
            tokenId: token.id,
            tokenHash: token.tokenHash,
            successor: fixture.refreshTokens.issue(late, token.familyId),
            now: late,
          },
        ),
      ).resolves.toEqual({ kind: 'invalid', reason: 'revoked' });
      fixture.clock.value = new Date(late.getTime() + 900_000);
      await expect(
        fixture.verifyAccessToken(response.accessToken),
      ).rejects.toMatchObject({ code: 'AUTH_USER_ACCESS_TOKEN_INVALID' });
    } finally {
      release();
      await Promise.allSettled([verifying]);
    }
  });

  it('does not restore a revoked Web Session by presenting the returned BFF token', async () => {
    const target = await fixture.seed();
    const bff = fixture.bff();
    const response = await bff.createWebSessionFromVerification({
      token: target.token.raw,
      browserBinding: BINDING,
    });
    expect(response).toBeDefined();
    await fixture.changes.changePassword(fixture.changeInput(target));
    await expect(
      bff.exchangeWebSession({ token: response?.token }, '127.0.0.1'),
    ).rejects.toMatchObject({ code: 'AUTH_WEB_SESSION_INVALID' });
    expect(
      await fixture.client.orm.public.WebSession.where({ revokedAt: null })
        .aggregate((aggregate) => ({ count: aggregate.count() }))
        .then(({ count }) => count),
    ).toBe(0);
    expect(
      await fixture.client.orm.public.RefreshToken.where({ revokedAt: null })
        .aggregate((aggregate) => ({ count: aggregate.count() }))
        .then(({ count }) => count),
    ).toBe(1);
  });
});
