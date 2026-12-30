import { ulid } from 'ulid';

import { PostgresPasswordChangeRepository } from '@/modules/auth/local-credentials/infrastructure/postgres-password-change.repository';
import type { ConsumeVerificationTokenInput } from '@/modules/auth/verification/application/verification-token-repository.port';
import { PostgresVerificationTokenRepository } from '@/modules/auth/verification/infrastructure/postgres-verification-token.repository';
import { PostgresRefreshSessionRepository } from '@/modules/auth/web-sessions/infrastructure/postgres-refresh-session.repository';
import { PostgresWebSessionRepository } from '@/modules/auth/web-sessions/infrastructure/postgres-web-session.repository';
import { racePausedFirst } from '../pause-before-commit';
import {
  BINDING,
  CHANGED_AT,
  DAY,
  NEW_PASSWORD,
  NOW,
  OLD_PASSWORD,
  type PasswordChangeVerificationFixture,
  installPasswordChangeVerificationLifecycle,
} from './password-change-verification.fixture';

let fixture: PasswordChangeVerificationFixture;

installPasswordChangeVerificationLifecycle((created) => {
  fixture = created;
});

async function expectUnchangedAccount(verificationTokenId: string) {
  expect(
    (await fixture.client.orm.public.AuthIdentity.firstOrThrow()).passwordHash,
  ).toBe(fixture.oldHash);
  expect(
    (
      await fixture.client.orm.public.EmailVerificationToken.where((f) =>
        f.id.eq(verificationTokenId),
      ).firstOrThrow()
    ).signedInAt,
  ).toBeNull();
  expect(
    await fixture.client.orm.public.RefreshToken.where({ revokedAt: null })
      .aggregate((aggregate) => ({ count: aggregate.count() }))
      .then(({ count }) => count),
  ).toBe(1);
  expect(
    await fixture.client.orm.public.WebSession.where({ revokedAt: null })
      .aggregate((aggregate) => ({ count: aggregate.count() }))
      .then(({ count }) => count),
  ).toBe(1);
  expect(
    await fixture.client.orm.public.EmailDeliveryRequest.aggregate(
      (aggregate) => ({ count: aggregate.count() }),
    ).then(({ count }) => count),
  ).toBe(0);
}

describe('password-change Verification Sign-in containment', () => {
  it('cancels an unused capability while retaining verification acknowledgement', async () => {
    const target = await fixture.seed();
    await expect(
      fixture.changes.changePassword(fixture.changeInput(target)),
    ).resolves.toBe(true);

    await expect(
      fixture.verification.consumeVerificationToken({
        tokenHash: target.token.hash,
        browserBindingHash: fixture.verificationTokens.hash(BINDING),
        signInSession: {
          kind: 'refresh',
          token: fixture.refreshTokens.issue(CHANGED_AT),
          issuedAt: CHANGED_AT,
        },
        now: CHANGED_AT,
      }),
    ).resolves.toEqual({ kind: 'verified' });
    expect(
      await fixture.client.orm.public.RefreshToken.aggregate((aggregate) => ({
        count: aggregate.count(),
      })).then(({ count }) => count),
    ).toBe(1);
  });

  describe.each(['refresh', 'web'] as const)(
    'from a %s caller',
    (callerKind) => {
      describe.each(['refresh', 'web'] as const)(
        'claim creating %s',
        (claimKind) => {
          it.each(['change', 'claim'] as const)(
            'contains renewable access when %s locks first',
            async (first) => {
              const target = await fixture.seed();
              const input = {
                ...fixture.changeInput(target),
                session: {
                  kind: callerKind,
                  id:
                    callerKind === 'refresh'
                      ? target.refresh.familyId
                      : target.web.id,
                },
              };
              const refresh = fixture.refreshTokens.issue(CHANGED_AT);
              const web = fixture.webTokens.issue(CHANGED_AT);
              const claimInput: ConsumeVerificationTokenInput = {
                tokenHash: target.token.hash,
                browserBindingHash: fixture.verificationTokens.hash(BINDING),
                signInSession:
                  claimKind === 'refresh'
                    ? { kind: 'refresh', token: refresh, issuedAt: CHANGED_AT }
                    : {
                        kind: 'web-session',
                        sessionId: web.id,
                        token: web,
                        issuedAt: CHANGED_AT,
                      },
                now: CHANGED_AT,
              };
              const [firstResult, secondResult] = await racePausedFirst<
                unknown,
                unknown
              >(
                fixture.pool,
                fixture.client,
                (paused) =>
                  first === 'change'
                    ? new PostgresPasswordChangeRepository(
                        paused,
                        fixture.outbox,
                      ).changePassword(input)
                    : new PostgresVerificationTokenRepository(
                        paused,
                        fixture.outbox,
                      ).consumeVerificationToken(claimInput),
                () =>
                  first === 'change'
                    ? fixture.verification.consumeVerificationToken(claimInput)
                    : fixture.changes.changePassword(input),
              );
              expect(firstResult).toEqual(
                first === 'change'
                  ? true
                  : { kind: 'signed_in', userId: target.userId },
              );
              expect(secondResult).toEqual(
                first === 'change' ? { kind: 'verified' } : true,
              );
              const refreshRows =
                await fixture.client.orm.public.RefreshToken.all();
              const webRows = await fixture.client.orm.public.WebSession.all();
              expect(
                refreshRows
                  .filter((row) => row.revokedAt === null)
                  .map((row) => row.familyId),
              ).toEqual(
                callerKind === 'refresh' ? [target.refresh.familyId] : [],
              );
              expect(
                webRows
                  .filter((row) => row.revokedAt === null)
                  .map((row) => row.id),
              ).toEqual(callerKind === 'web' ? [target.web.id] : []);
              expect(refreshRows.some((row) => row.id === refresh.id)).toBe(
                first === 'claim' && claimKind === 'refresh',
              );
              expect(webRows.some((row) => row.id === web.id)).toBe(
                first === 'claim' && claimKind === 'web',
              );
              await expect(
                new PostgresRefreshSessionRepository(
                  fixture.client,
                ).rotateRefreshToken({
                  tokenId: refresh.id,
                  tokenHash: refresh.hash,
                  successor: fixture.refreshTokens.issue(
                    CHANGED_AT,
                    refresh.familyId,
                  ),
                  now: CHANGED_AT,
                }),
              ).resolves.toEqual({
                kind: 'invalid',
                reason:
                  first === 'claim' && claimKind === 'refresh'
                    ? 'revoked'
                    : 'missing',
              });
              await expect(
                new PostgresWebSessionRepository(
                  fixture.client,
                ).findExchangeableWebSession({
                  tokenHash: web.hash,
                  now: CHANGED_AT,
                }),
              ).resolves.toBeUndefined();
            },
          );
        },
      );

      it('preserves a live caller session created by Verification Sign-in', async () => {
        const target = await fixture.seed();
        const refresh = fixture.refreshTokens.issue(NOW);
        const web = fixture.webTokens.issue(NOW);
        await expect(
          fixture.verification.consumeVerificationToken({
            tokenHash: target.token.hash,
            browserBindingHash: fixture.verificationTokens.hash(BINDING),
            signInSession:
              callerKind === 'refresh'
                ? { kind: 'refresh', token: refresh, issuedAt: NOW }
                : {
                    kind: 'web-session',
                    sessionId: web.id,
                    token: web,
                    issuedAt: NOW,
                  },
            now: NOW,
          }),
        ).resolves.toEqual({ kind: 'signed_in', userId: target.userId });
        const session = {
          kind: callerKind,
          id: callerKind === 'refresh' ? refresh.familyId : web.id,
        };
        await fixture.passwordChange.change({
          userId: target.userId,
          session,
          currentPassword: OLD_PASSWORD,
          newPassword: NEW_PASSWORD,
          ip: '127.0.0.1',
        });
        expect(
          await fixture.client.orm.public.RefreshToken.where({
            revokedAt: null,
          })
            .aggregate((aggregate) => ({ count: aggregate.count() }))
            .then(({ count }) => count),
        ).toBe(callerKind === 'refresh' ? 1 : 0);
        expect(
          await fixture.client.orm.public.WebSession.where({ revokedAt: null })
            .aggregate((aggregate) => ({ count: aggregate.count() }))
            .then(({ count }) => count),
        ).toBe(callerKind === 'web' ? 1 : 0);
        const preserved =
          callerKind === 'refresh'
            ? await fixture.client.orm.public.RefreshToken.where((f) =>
                f.id.eq(refresh.id),
              ).firstOrThrow()
            : await fixture.client.orm.public.WebSession.where((f) =>
                f.id.eq(web.id),
              ).firstOrThrow();
        expect(preserved.revokedAt).toBeNull();
      });

      it('allows a caller with an already-revoked session without reviving it', async () => {
        const target = await fixture.seed();
        await fixture.client.orm.public.RefreshToken.where({
          userAccountId: target.userId,
        }).updateAll({ revokedAt: NOW });
        await fixture.client.orm.public.WebSession.where({
          userAccountId: target.userId,
        }).updateAll({ revokedAt: NOW });
        const identity = {
          kind: callerKind,
          id:
            callerKind === 'refresh' ? target.refresh.familyId : target.web.id,
        };
        const issued = await fixture.accessTokens.issue(
          target.userId,
          identity,
        );
        const principal = await fixture.verifyAccessToken(issued.token);
        await fixture.passwordChange.change({
          userId: principal.userId,
          session: principal.session,
          currentPassword: OLD_PASSWORD,
          newPassword: NEW_PASSWORD,
          ip: '127.0.0.1',
        });
        expect(
          await fixture.hasher.verify(
            NEW_PASSWORD,
            (await fixture.client.orm.public.AuthIdentity.firstOrThrow())
              .passwordHash ?? '',
          ),
        ).toBe(true);
        expect(
          await fixture.client.orm.public.RefreshToken.where({
            revokedAt: null,
          })
            .aggregate((aggregate) => ({ count: aggregate.count() }))
            .then(({ count }) => count),
        ).toBe(0);
        expect(
          await fixture.client.orm.public.WebSession.where({ revokedAt: null })
            .aggregate((aggregate) => ({ count: aggregate.count() }))
            .then(({ count }) => count),
        ).toBe(0);
      });
    },
  );

  it('rolls back capabilities, password, reset tokens, sessions and the queued notice together', async () => {
    const target = await fixture.seed();
    await fixture.client.orm.public.PasswordResetToken.create({
      id: `prt_${ulid()}`,
      userAccountId: target.userId,
      tokenHash: 'a'.repeat(64),
      expiresAt: target.token.expiresAt,
      createdAt: NOW,
    });
    const failing = new PostgresPasswordChangeRepository(fixture.client, {
      withAdmission: (kind, operation) =>
        fixture.outbox.withAdmission(kind, operation),
      reserveAuthenticationEmailRecipient: (transaction, input) =>
        fixture.outbox.reserveAuthenticationEmailRecipient(transaction, input),
      withdraw: (transaction, input) =>
        fixture.outbox.withdraw(transaction, input),
      queue: async (transaction, input) => {
        await fixture.outbox.queue(transaction, input);
        throw new Error('notice queue failed');
      },
    });
    await expect(
      failing.changePassword(fixture.changeInput(target)),
    ).rejects.toThrow('notice queue failed');
    await expectUnchangedAccount(target.token.id);
    expect(
      await fixture.client.orm.public.PasswordResetToken.where({
        consumedAt: null,
      })
        .aggregate((aggregate) => ({ count: aggregate.count() }))
        .then(({ count }) => count),
    ).toBe(1);
  });

  it('leaves all state unchanged when the current password is wrong', async () => {
    const target = await fixture.seed();
    await expect(
      fixture.passwordChange.change({
        userId: target.userId,
        session: fixture.changeInput(target).session,
        currentPassword: 'wrong password',
        newPassword: NEW_PASSWORD,
        ip: '127.0.0.1',
      }),
    ).rejects.toMatchObject({ code: 'AUTH_CREDENTIALS_INVALID' });
    await expectUnchangedAccount(target.token.id);
  });

  it('cancels every verified bound unused token, including expired ones, without touching other states or accounts', async () => {
    const target = await fixture.seed();
    const other = await fixture.seed();
    const rows = [
      {
        name: 'second',
        bound: true,
        reason: 'verified',
        expiresAt: target.token.expiresAt,
        signedInAt: null,
      },
      {
        name: 'expired',
        bound: true,
        reason: 'verified',
        expiresAt: new Date(NOW.getTime() - DAY),
        signedInAt: null,
      },
      {
        name: 'unbound',
        bound: false,
        reason: 'verified',
        expiresAt: target.token.expiresAt,
        signedInAt: null,
      },
      {
        name: 'claimed',
        bound: true,
        reason: 'verified',
        expiresAt: target.token.expiresAt,
        signedInAt: NOW,
      },
      {
        name: 'open',
        bound: true,
        reason: null,
        expiresAt: target.token.expiresAt,
        signedInAt: null,
      },
      {
        name: 'superseded',
        bound: true,
        reason: 'superseded',
        expiresAt: target.token.expiresAt,
        signedInAt: null,
      },
    ];
    for (const row of rows) {
      await fixture.client.orm.public.EmailVerificationToken.create({
        id: `evt_${ulid()}`,
        userAccountId: target.userId,
        tokenHash: fixture.verificationTokens.hash(row.name),
        expiresAt: row.expiresAt,
        createdAt: new Date(NOW.getTime() - 2 * DAY),
        consumedAt: row.reason === null ? null : NOW,
        consumedReason: row.reason,
        browserBindingHash: row.bound
          ? fixture.verificationTokens.hash(BINDING)
          : null,
        signedInAt: row.signedInAt,
      });
    }
    await fixture.changes.changePassword(fixture.changeInput(target));
    for (const row of rows) {
      const stored =
        await fixture.client.orm.public.EmailVerificationToken.where((f) =>
          f.tokenHash.eq(fixture.verificationTokens.hash(row.name)),
        ).firstOrThrow();
      expect(stored.signedInAt).toEqual(
        row.name === 'second' || row.name === 'expired'
          ? CHANGED_AT
          : row.signedInAt,
      );
      expect(stored.consumedReason).toBe(row.reason);
    }
    expect(
      (
        await fixture.client.orm.public.EmailVerificationToken.where((f) =>
          f.id.eq(other.token.id),
        ).firstOrThrow()
      ).signedInAt,
    ).toBeNull();
  });
});
