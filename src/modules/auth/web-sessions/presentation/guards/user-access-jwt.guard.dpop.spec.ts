import { AppError } from '@/common/errors/app-error';
import type { AuthRateLimiterPort } from '@/modules/auth/rate-limit/application/auth-rate-limiter.port';
import { invalidUserAccessToken } from '@/modules/auth/shared/application/local-auth-errors';
import { createInMemoryAuthState } from '@/modules/auth/testing/in-memory/in-memory-auth.state';
import { InMemoryUserAccessTokenRevocationAdapter } from '@/modules/auth/testing/in-memory/in-memory-user-access-token-revocation.adapter';
import { InMemoryUserAccountAdapter } from '@/modules/auth/testing/in-memory/in-memory-user-account.adapter';
import { ALLOW_ALL_AUTH_RATE_LIMITER } from '@/modules/auth/testing/stubs/allow-all-auth-rate-limiter';
import { unboundedUserAccessVerificationAdmission } from '@/modules/auth/testing/stubs/unbounded-user-access-verification-admission';
import type {
  DpopMode,
  DpopTokenUse,
} from '@/modules/auth/web-sessions/application/access-token/user-access-token-dpop.port';
import type { VerifiedUserAccessToken } from '@/modules/auth/web-sessions/application/access-token/user-access-token.port';

import {
  TOKEN,
  context,
  refreshToken,
  requestWith,
  setup,
  unboundWebToken,
  webToken,
} from '../../../../../../test/support/auth/user-access-jwt.guard.dpop.spec-support';
import { UserAccessJwtGuard } from './user-access-jwt.guard';

describe('UserAccessJwtGuard token use accounting', () => {
  it.each<[DpopMode, string, VerifiedUserAccessToken, DpopTokenUse]>([
    ['off', `Bearer ${TOKEN}`, webToken, { scheme: 'bearer', session: 'web' }],
    [
      'verify',
      `Bearer ${TOKEN}`,
      refreshToken,
      { scheme: 'bearer', session: 'refresh' },
    ],
    ['verify', `DPoP ${TOKEN}`, webToken, { scheme: 'dpop', session: 'web' }],
  ])(
    '%s: counts one %s use of a token under its scheme and session',
    async (mode, authorization, token, expected) => {
      const { guard, uses, response } = setup(mode, token);

      await guard.canActivate(
        context(requestWith({ authorization, dpop: 'p' }), response),
      );

      expect(uses).toEqual([expected]);
    },
  );

  it.each(['Bearer', 'DPoP'])(
    'still measures a verified %s token use when the request budget refuses it',
    async (scheme) => {
      const { guard, uses, response } = setup('verify', webToken, undefined, {
        ...ALLOW_ALL_AUTH_RATE_LIMITER,
        consume: async () => ({ allowed: false, retryAfterMs: 60_000 }),
      });

      await expect(
        guard.canActivate(
          context(
            requestWith({ authorization: `${scheme} ${TOKEN}`, dpop: 'p' }),
            response,
          ),
        ),
      ).rejects.toMatchObject({ code: 'RATE_LIMITED', httpStatus: 429 });

      expect(uses).toEqual([{ scheme: scheme.toLowerCase(), session: 'web' }]);
    },
  );

  it('enforce: still counts the Bearer use it refuses, so the remaining Bearer traffic is measurable', async () => {
    const { guard, uses, response } = setup('enforce', unboundWebToken);

    await expect(
      guard.canActivate(
        context(requestWith({ authorization: `Bearer ${TOKEN}` }), response),
      ),
    ).rejects.toMatchObject({ code: 'AUTH_USER_ACCESS_TOKEN_INVALID' });

    expect(uses).toEqual([{ scheme: 'bearer', session: 'web' }]);
  });

  it('counts nothing for a request whose token never verified', async () => {
    const state = createInMemoryAuthState();
    const uses: DpopTokenUse[] = [];
    const guard = new UserAccessJwtGuard(
      {
        verify: async () => {
          throw invalidUserAccessToken();
        },
      },
      new InMemoryUserAccountAdapter(state),
      new InMemoryUserAccessTokenRevocationAdapter(),
      {
        mode: 'verify',
        recordUse: (use) => uses.push(use),
        verifier: { verify: async () => undefined },
      },
      ALLOW_ALL_AUTH_RATE_LIMITER,
      unboundedUserAccessVerificationAdmission(),
    );

    await expect(
      guard.canActivate(
        context(requestWith({ authorization: `Bearer ${TOKEN}` }), {
          header: jest.fn(),
        }),
      ),
    ).rejects.toMatchObject({ code: 'AUTH_USER_ACCESS_TOKEN_INVALID' });
    expect(uses).toEqual([]);
  });

  it('spends nothing when a verified DPoP token fails proof validation', async () => {
    const rateLimitCalls: Parameters<AuthRateLimiterPort['consume']>[0][] = [];
    const { guard, response } = setup(
      'verify',
      webToken,
      {
        verify: async () => {
          throw invalidUserAccessToken();
        },
      },
      {
        check: async () => ({ allowed: true }),
        consume: async (input) => {
          rateLimitCalls.push(input);
          return { allowed: false, retryAfterMs: 60_000 };
        },
      },
    );

    await expect(
      guard.canActivate(
        context(
          requestWith({
            authorization: `DPoP ${TOKEN}`,
            dpop: 'invalid-proof',
          }),
          response,
        ),
      ),
    ).rejects.toMatchObject({ code: 'AUTH_USER_ACCESS_TOKEN_INVALID' });

    expect(rateLimitCalls).toEqual([]);
  });

  it('checks every DPoP proof but spends only once for a remembered revoked token', async () => {
    let proofChecks = 0;
    let statusReads = 0;
    let revocationReads = 0;
    let spends = 0;
    const guard = new UserAccessJwtGuard(
      { verify: async () => webToken },
      {
        findUserAccountStatus: async () => {
          statusReads += 1;
          return 'active';
        },
      },
      {
        revoke: async () => undefined,
        isRevoked: async () => {
          revocationReads += 1;
          return true;
        },
        listActiveRevocations: async () => [],
      },
      {
        mode: 'verify',
        verifier: {
          verify: async () => {
            proofChecks += 1;
            return undefined;
          },
        },
      },
      {
        check: async () => ({ allowed: true }),
        consume: async () => {
          spends += 1;
          return { allowed: true };
        },
      },
      unboundedUserAccessVerificationAdmission(),
    );

    for (let attempt = 0; attempt < 5; attempt += 1) {
      await expect(
        guard.canActivate(
          context(
            requestWith({
              authorization: `DPoP ${TOKEN}`,
              dpop: `proof-${attempt}`,
            }),
            { header: jest.fn() },
          ),
        ),
      ).rejects.toMatchObject({
        code: 'AUTH_USER_ACCESS_TOKEN_INVALID',
        httpStatus: 401,
      });
    }

    expect({ proofChecks, statusReads, revocationReads, spends }).toEqual({
      proofChecks: 5,
      statusReads: 1,
      revocationReads: 1,
      spends: 1,
    });
  });

  it('bounds authoritative reads but still verifies the proof for requests the budget refuses', async () => {
    let statusReads = 0;
    let revocationReads = 0;
    let verifications = 0;
    let proofs = 0;
    let count = 0;
    const guard = new UserAccessJwtGuard(
      {
        verify: async () => {
          verifications += 1;
          return webToken;
        },
      },
      {
        findUserAccountStatus: async () => {
          statusReads += 1;
          return 'active';
        },
      },
      {
        revoke: async () => undefined,
        isRevoked: async () => {
          revocationReads += 1;
          return false;
        },
        listActiveRevocations: async () => [],
      },
      {
        mode: 'verify',
        verifier: {
          verify: async () => {
            proofs += 1;
            return undefined;
          },
        },
      },
      {
        check: async () => ({ allowed: true }),
        consume: async (input) => {
          count += 1;
          return count <= input.limit
            ? { allowed: true }
            : { allowed: false, retryAfterMs: 60_000 };
        },
      },
      unboundedUserAccessVerificationAdmission(),
    );

    let accepted = 0;
    let rateLimited = 0;
    for (let attempt = 0; attempt < 125; attempt += 1) {
      try {
        await guard.canActivate(
          context(
            requestWith({ authorization: `DPoP ${TOKEN}`, dpop: 'the-proof' }),
            { header: jest.fn() },
          ),
        );
        accepted += 1;
      } catch (error) {
        if (error instanceof AppError && error.code === 'RATE_LIMITED') {
          rateLimited += 1;
        } else {
          throw error;
        }
      }
    }

    expect({
      accepted,
      rateLimited,
      verifications,
      proofs,
      statusReads,
      revocationReads,
    }).toEqual({
      accepted: 120,
      rateLimited: 5,
      verifications: 125,
      proofs: 125,
      statusReads: 120,
      revocationReads: 120,
    });
  });
});
