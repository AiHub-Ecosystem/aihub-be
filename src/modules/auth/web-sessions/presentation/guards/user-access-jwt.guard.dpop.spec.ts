import type { ExecutionContext } from '@nestjs/common';

import { AppError } from '@/common/errors/app-error';
import type { AuthRateLimiterPort } from '@/modules/auth/rate-limit/application/auth-rate-limiter.port';
import { invalidUserAccessToken } from '@/modules/auth/shared/application/local-auth-errors';
import {
  createInMemoryAuthState,
  seedAccount,
} from '@/modules/auth/testing/in-memory/in-memory-auth.state';
import { InMemoryUserAccessTokenRevocationAdapter } from '@/modules/auth/testing/in-memory/in-memory-user-access-token-revocation.adapter';
import { InMemoryUserAccountAdapter } from '@/modules/auth/testing/in-memory/in-memory-user-account.adapter';
import { ALLOW_ALL_AUTH_RATE_LIMITER } from '@/modules/auth/testing/stubs/allow-all-auth-rate-limiter';
import type {
  DpopMode,
  DpopProofInput,
  DpopProofVerifierPort,
  DpopTokenUse,
} from '@/modules/auth/web-sessions/application/access-token/user-access-token-dpop.port';
import type { VerifiedUserAccessToken } from '@/modules/auth/web-sessions/application/access-token/user-access-token.port';

import { UserAccessJwtGuard } from './user-access-jwt.guard';

const ISSUER = 'https://api.test.aihub.example.com';
const TOKEN = 'compact.token.value';

const webSession = {
  kind: 'web',
  id: 'wss_01J00000000000000000000000',
} as const;
const webToken: VerifiedUserAccessToken = {
  userId: 'usr_01J00000000000000000000000',
  issuer: ISSUER,
  jti: 'jti_01',
  validUntil: new Date(Date.now() + 960_000),
  session: webSession,
  jkt: 'bound-thumbprint',
};
const unboundWebToken: VerifiedUserAccessToken = {
  userId: webToken.userId,
  issuer: ISSUER,
  jti: 'jti_02',
  validUntil: webToken.validUntil,
  session: webSession,
};
const refreshToken: VerifiedUserAccessToken = {
  userId: webToken.userId,
  issuer: ISSUER,
  jti: 'jti_03',
  validUntil: webToken.validUntil,
  session: { kind: 'refresh', id: 'rfs_01J00000000000000000000000' },
};

function context(
  request: Record<string, unknown>,
  response: { header: jest.Mock },
): ExecutionContext {
  return {
    switchToHttp: () => ({
      getRequest: () => request,
      getResponse: () => response,
    }),
  } as unknown as ExecutionContext;
}

function requestWith(
  headers: Record<string, string | string[]>,
): Record<string, unknown> {
  return {
    method: 'GET',
    protocol: 'https',
    host: 'api.test.aihub.example.com',
    hostname: 'api.test.aihub.example.com',
    url: '/v1/me?limit=5',
    headers,
  };
}

function setup(
  mode: DpopMode,
  token: VerifiedUserAccessToken,
  proofVerifier: DpopProofVerifierPort = { verify: async () => undefined },
  rateLimiter: AuthRateLimiterPort = ALLOW_ALL_AUTH_RATE_LIMITER,
) {
  const state = createInMemoryAuthState();
  seedAccount(state, {
    userId: token.userId,
    email: 'person@example.com',
    passwordHash: '$argon2id$fake',
    status: 'active',
  });
  const seen: DpopProofInput[] = [];
  const uses: DpopTokenUse[] = [];
  const guard = new UserAccessJwtGuard(
    { verify: async () => token },
    new InMemoryUserAccountAdapter(state),
    new InMemoryUserAccessTokenRevocationAdapter(),
    {
      mode,
      recordUse: (use) => uses.push(use),
      verifier: {
        verify: async (input) => {
          seen.push(input);
          return proofVerifier.verify(input);
        },
      },
    },
    rateLimiter,
  );
  return { guard, seen, uses, response: { header: jest.fn() } };
}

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

describe('UserAccessJwtGuard DPoP modes', () => {
  it('off: refuses the DPoP scheme and never consults the proof verifier', async () => {
    const { guard, seen, response } = setup('off', webToken);

    await expect(
      guard.canActivate(
        context(
          requestWith({ authorization: `DPoP ${TOKEN}`, dpop: 'proof' }),
          response,
        ),
      ),
    ).rejects.toMatchObject({ code: 'AUTH_USER_ACCESS_TOKEN_INVALID' });
    expect(seen).toEqual([]);
  });

  it.each<DpopMode>(['verify', 'enforce'])(
    '%s: accepts a bound token with a valid proof and checks it against the request',
    async (mode) => {
      const { guard, seen, response } = setup(mode, webToken);
      const request = requestWith({
        authorization: `DPoP ${TOKEN}`,
        dpop: 'the-proof',
      });

      await expect(guard.canActivate(context(request, response))).resolves.toBe(
        true,
      );

      expect(seen).toEqual([
        {
          proof: 'the-proof',
          method: 'GET',
          url: 'https://api.test.aihub.example.com/v1/me',
          accessToken: TOKEN,
          expectedJkt: 'bound-thumbprint',
          issuer: ISSUER,
        },
      ]);
      expect(request['aihubUser']).toMatchObject({ userId: webToken.userId });
    },
  );

  it('preserves a non-default port in the DPoP proof target URL', async () => {
    const { guard, seen, response } = setup('verify', webToken);
    const request = requestWith({
      authorization: `DPoP ${TOKEN}`,
      dpop: 'the-proof',
    });
    request['host'] = 'api.test.aihub.example.com:3443';

    await expect(guard.canActivate(context(request, response))).resolves.toBe(
      true,
    );

    expect(seen[0]?.url).toBe('https://api.test.aihub.example.com:3443/v1/me');
  });

  it('verify: still accepts Bearer for a web-session token', async () => {
    const { guard, response } = setup('verify', unboundWebToken);

    await expect(
      guard.canActivate(
        context(requestWith({ authorization: `Bearer ${TOKEN}` }), response),
      ),
    ).resolves.toBe(true);
  });

  it('enforce: refuses Bearer for a web-session token and challenges with DPoP', async () => {
    const { guard, response } = setup('enforce', unboundWebToken);

    await expect(
      guard.canActivate(
        context(requestWith({ authorization: `Bearer ${TOKEN}` }), response),
      ),
    ).rejects.toMatchObject({
      code: 'AUTH_USER_ACCESS_TOKEN_INVALID',
      httpStatus: 401,
    });
    expect(response.header).toHaveBeenCalledWith(
      'WWW-Authenticate',
      'DPoP algs="ES256"',
    );
  });

  it('enforce: leaves Bearer working for a token that is not a web-session token', async () => {
    const { guard, response } = setup('enforce', refreshToken);

    await expect(
      guard.canActivate(
        context(requestWith({ authorization: `Bearer ${TOKEN}` }), response),
      ),
    ).resolves.toBe(true);
  });

  it.each([
    [
      'a token that was never bound to a key',
      unboundWebToken,
      { authorization: `DPoP ${TOKEN}`, dpop: 'p' },
    ],
    ['a missing DPoP header', webToken, { authorization: `DPoP ${TOKEN}` }],
    [
      'a duplicated DPoP header',
      webToken,
      { authorization: `DPoP ${TOKEN}`, dpop: ['a', 'b'] },
    ],
  ])(
    'verify: refuses the DPoP scheme with %s',
    async (_label, token, headers) => {
      const { guard, seen, response } = setup('verify', token);

      await expect(
        guard.canActivate(context(requestWith(headers), response)),
      ).rejects.toMatchObject({ code: 'AUTH_USER_ACCESS_TOKEN_INVALID' });
      expect(seen.length).toBeLessThanOrEqual(0);
    },
  );

  it('refuses a proof the verifier rejects', async () => {
    const { guard, response } = setup('enforce', webToken, {
      verify: async () => {
        throw invalidUserAccessToken();
      },
    });

    await expect(
      guard.canActivate(
        context(
          requestWith({ authorization: `DPoP ${TOKEN}`, dpop: 'p' }),
          response,
        ),
      ),
    ).rejects.toMatchObject({
      code: 'AUTH_USER_ACCESS_TOKEN_INVALID',
      httpStatus: 401,
    });
  });

  it('fails closed with a retryable 503, never a fallback, when replay state is unavailable', async () => {
    const { guard, response } = setup('enforce', webToken, {
      verify: async () => {
        throw new Error('redis down');
      },
    });

    await expect(
      guard.canActivate(
        context(
          requestWith({ authorization: `DPoP ${TOKEN}`, dpop: 'p' }),
          response,
        ),
      ),
    ).rejects.toMatchObject({
      code: 'REDIS_UNAVAILABLE',
      httpStatus: 503,
      retryable: true,
    });
  });
});
