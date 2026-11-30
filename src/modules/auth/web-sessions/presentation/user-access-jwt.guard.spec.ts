import type { ExecutionContext } from '@nestjs/common';

import type { AuthRateLimiterPort } from '@/modules/auth/rate-limit/application/auth-rate-limiter.port';
import {
  createInMemoryAuthState,
  seedAccount,
} from '@/modules/auth/testing/in-memory-auth.state';
import { InMemoryUserAccessTokenRevocationAdapter } from '@/modules/auth/testing/in-memory-user-access-token-revocation.adapter';
import { InMemoryUserAccountAdapter } from '@/modules/auth/testing/in-memory-user-account.adapter';
import type { DpopGuardPolicy } from '@/modules/auth/web-sessions/application/user-access-token-dpop.port';
import type {
  UserAccessTokenVerifierPort,
  VerifiedUserAccessToken,
} from '@/modules/auth/web-sessions/application/user-access-token.port';
import { UserAccessJwtGuard } from './user-access-jwt.guard';

function context(
  request: Record<string, unknown>,
  response: { header: jest.Mock } = { header: jest.fn() },
): ExecutionContext {
  return {
    switchToHttp: () => ({
      getRequest: () => request,
      getResponse: () => response,
    }),
  } as unknown as ExecutionContext;
}

const DPOP_OFF_POLICY: DpopGuardPolicy = {
  mode: 'off',
  verifier: { verify: async () => undefined },
};

function rateLimiter(
  calls: Parameters<AuthRateLimiterPort['consume']>[0][] = [],
  allowed = true,
): AuthRateLimiterPort {
  return {
    check: async () => ({ allowed }),
    consume: async (input) => {
      calls.push(input);
      return allowed
        ? { allowed: true }
        : { allowed: false, retryAfterMs: 2_500 };
    },
  };
}

describe('UserAccessJwtGuard', () => {
  const verified: VerifiedUserAccessToken = {
    userId: 'usr_01J00000000000000000000000',
    issuer: 'https://api.test.aihub.example.com',
    jti: 'jti_01',
    validUntil: new Date(Date.now() + 960_000),
  };

  /** The guard reads the account status, so the case composes that adapter. */
  function makeGuard(
    verifier: UserAccessTokenVerifierPort = { verify: async () => verified },
    status: 'active' | 'disabled' = 'active',
    revocations = new InMemoryUserAccessTokenRevocationAdapter(),
    limiter: AuthRateLimiterPort = rateLimiter(),
  ): UserAccessJwtGuard {
    const state = createInMemoryAuthState();
    seedAccount(state, {
      userId: verified.userId,
      email: 'person@example.com',
      passwordHash: '$argon2id$fake',
      status,
    });
    return new UserAccessJwtGuard(
      verifier,
      new InMemoryUserAccountAdapter(state),
      revocations,
      DPOP_OFF_POLICY,
      limiter,
    );
  }

  it('accepts exactly one case-insensitive bearer token and stores only user identity', async () => {
    const request: Record<string, unknown> = {
      headers: { authorization: 'bEaReR compact.token.value' },
    };
    const guard = makeGuard();

    await expect(guard.canActivate(context(request))).resolves.toBe(true);
    expect(request['aihubUser']).toEqual({ userId: verified.userId });
  });

  it('spends one base-budget unit for the verified user account', async () => {
    const calls: Parameters<AuthRateLimiterPort['consume']>[0][] = [];
    const guard = makeGuard(undefined, 'active', undefined, rateLimiter(calls));

    await guard.canActivate(
      context({ headers: { authorization: 'Bearer compact.token.value' } }),
    );

    expect(calls).toEqual([
      {
        scope: 'bearer_user',
        key: verified.userId,
        limit: 120,
        windowMs: 60_000,
      },
    ]);
  });

  it('refuses an exhausted budget before the protected handler can run', async () => {
    const handler = jest.fn();
    const guard = makeGuard(
      undefined,
      'active',
      undefined,
      rateLimiter([], false),
    );

    await expect(async () => {
      await guard.canActivate(
        context({ headers: { authorization: 'Bearer compact.token.value' } }),
      );
      handler();
    }).rejects.toMatchObject({
      code: 'RATE_LIMITED',
      httpStatus: 429,
      retryAfterMs: 2_500,
    });
    expect(handler).not.toHaveBeenCalled();
  });

  it('exposes a verified session identity to authenticated routes', async () => {
    const session = {
      kind: 'refresh',
      id: 'rtf_01J00000000000000000000000',
    } as const;
    const request: Record<string, unknown> = {
      headers: { authorization: 'Bearer compact.token.value' },
    };
    const guard = makeGuard({
      verify: async () => ({ ...verified, session }),
    });

    await expect(guard.canActivate(context(request))).resolves.toBe(true);
    expect(request['aihubUser']).toEqual({
      userId: verified.userId,
      session,
    });
  });

  it.each<[string, { readonly authorization?: string | string[] }]>([
    ['missing', {}],
    ['duplicate', { authorization: ['Bearer one', 'Bearer two'] }],
    ['wrong scheme', { authorization: 'Basic compact.token.value' }],
    ['extra token', { authorization: 'Bearer one.two.three four' }],
  ])(
    'rejects %s with the correct generic boundary error',
    async (_label, headers) => {
      const response = { header: jest.fn() };
      const calls: Parameters<AuthRateLimiterPort['consume']>[0][] = [];
      const guard = makeGuard(
        undefined,
        'active',
        undefined,
        rateLimiter(calls),
      );

      await expect(
        guard.canActivate(context({ headers }, response)),
      ).rejects.toMatchObject({
        code:
          headers.authorization === undefined
            ? 'AUTH_USER_ACCESS_TOKEN_REQUIRED'
            : 'AUTH_USER_ACCESS_TOKEN_INVALID',
        httpStatus: 401,
      });
      expect(response.header).toHaveBeenCalledWith(
        'WWW-Authenticate',
        'Bearer',
      );
      expect(calls).toEqual([]);
    },
  );

  it.each([
    ['query', { query: { access_token: 'compact.token.value' } }],
    ['cookie', { cookies: { access_token: 'compact.token.value' } }],
  ])('rejects a %s token source', async (_label, source) => {
    const response = { header: jest.fn() };
    const guard = makeGuard();

    await expect(
      guard.canActivate(
        context(
          {
            headers: { authorization: 'Bearer compact.token.value' },
            ...source,
          },
          response,
        ),
      ),
    ).rejects.toMatchObject({
      code: 'AUTH_USER_ACCESS_TOKEN_INVALID',
      httpStatus: 401,
    });
    expect(response.header).toHaveBeenCalledWith('WWW-Authenticate', 'Bearer');
  });

  it('rejects a validly signed token when the durable account is no longer active', async () => {
    const calls: Parameters<AuthRateLimiterPort['consume']>[0][] = [];
    const guard = makeGuard(
      undefined,
      'disabled',
      undefined,
      rateLimiter(calls, false),
    );

    await expect(
      guard.canActivate(
        context({ headers: { authorization: 'Bearer compact.token.value' } }),
      ),
    ).rejects.toMatchObject({
      code: 'AUTH_USER_ACCESS_TOKEN_INVALID',
      httpStatus: 401,
    });
    expect(calls).toEqual([]);
  });

  it('rejects a validly signed token whose account no longer exists', async () => {
    const state = createInMemoryAuthState();
    const calls: Parameters<AuthRateLimiterPort['consume']>[0][] = [];
    const guard = new UserAccessJwtGuard(
      { verify: async () => verified },
      new InMemoryUserAccountAdapter(state),
      new InMemoryUserAccessTokenRevocationAdapter(),
      DPOP_OFF_POLICY,
      rateLimiter(calls, false),
    );

    await expect(
      guard.canActivate(
        context({ headers: { authorization: 'Bearer compact.token.value' } }),
      ),
    ).rejects.toMatchObject({
      code: 'AUTH_USER_ACCESS_TOKEN_INVALID',
      httpStatus: 401,
    });
    expect(calls).toEqual([]);
  });

  it('rejects a JWT found in durable revocation state', async () => {
    const calls: Parameters<AuthRateLimiterPort['consume']>[0][] = [];
    const revocations = new InMemoryUserAccessTokenRevocationAdapter();
    await revocations.revoke({
      issuer: verified.issuer,
      jti: verified.jti,
      effectiveExpiresAt: verified.validUntil,
    });
    const guard = makeGuard(
      undefined,
      'active',
      revocations,
      rateLimiter(calls, false),
    );

    await expect(
      guard.canActivate(
        context({ headers: { authorization: 'Bearer compact.token.value' } }),
      ),
    ).rejects.toMatchObject({
      code: 'AUTH_USER_ACCESS_TOKEN_INVALID',
      httpStatus: 401,
    });
    expect(calls).toEqual([]);
  });

  it('does not spend the budget when token verification fails', async () => {
    const calls: Parameters<AuthRateLimiterPort['consume']>[0][] = [];
    const guard = makeGuard(
      {
        verify: async () => {
          throw new Error('invalid signature');
        },
      },
      'active',
      undefined,
      rateLimiter(calls),
    );

    await expect(
      guard.canActivate(
        context({ headers: { authorization: 'Bearer compact.token.value' } }),
      ),
    ).rejects.toMatchObject({ code: 'AUTH_USER_ACCESS_TOKEN_INVALID' });
    expect(calls).toEqual([]);
  });

  it('fails closed with a retryable database error when revocation state is unavailable', async () => {
    const revocations = new InMemoryUserAccessTokenRevocationAdapter();
    revocations.failLookup = true;
    const calls: Parameters<AuthRateLimiterPort['consume']>[0][] = [];
    const guard = makeGuard(
      undefined,
      'active',
      revocations,
      rateLimiter(calls, false),
    );

    await expect(
      guard.canActivate(
        context({ headers: { authorization: 'Bearer compact.token.value' } }),
      ),
    ).rejects.toMatchObject({
      code: 'DATABASE_UNAVAILABLE',
      httpStatus: 503,
      retryable: true,
    });
    expect(calls).toEqual([]);
  });
});
