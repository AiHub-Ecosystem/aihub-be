import { unboundedUserAccessVerificationAdmission } from '@/modules/auth/testing/stubs/unbounded-user-access-verification-admission';
import type { ExecutionContext } from '@nestjs/common';

import { AppError } from '@/common/errors/app-error';
import type { AuthRateLimiterPort } from '@/modules/auth/rate-limit/application/auth-rate-limiter.port';
import {
  createInMemoryAuthState,
  seedAccount,
} from '@/modules/auth/testing/in-memory/in-memory-auth.state';
import { InMemoryUserAccessTokenRevocationAdapter } from '@/modules/auth/testing/in-memory/in-memory-user-access-token-revocation.adapter';
import { InMemoryUserAccountAdapter } from '@/modules/auth/testing/in-memory/in-memory-user-account.adapter';
import type { DpopGuardPolicy } from '@/modules/auth/web-sessions/application/access-token/user-access-token-dpop.port';
import type {
  UserAccessTokenVerifierPort,
  VerifiedUserAccessToken,
} from '@/modules/auth/web-sessions/application/access-token/user-access-token.port';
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
  function makeGuard({
    verifier = { verify: async () => verified },
    status = 'active',
    revocations = new InMemoryUserAccessTokenRevocationAdapter(),
    limiter = rateLimiter(),
  }: {
    verifier?: UserAccessTokenVerifierPort;
    status?: 'active' | 'disabled';
    revocations?: InMemoryUserAccessTokenRevocationAdapter;
    limiter?: AuthRateLimiterPort;
  } = {}): UserAccessJwtGuard {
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
      unboundedUserAccessVerificationAdmission(),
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
    const guard = makeGuard({ limiter: rateLimiter(calls) });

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

  it('refuses an exhausted budget with the wait', async () => {
    const guard = makeGuard({ limiter: rateLimiter([], false) });

    await expect(
      guard.canActivate(
        context({ headers: { authorization: 'Bearer compact.token.value' } }),
      ),
    ).rejects.toMatchObject({
      code: 'RATE_LIMITED',
      httpStatus: 429,
      retryAfterMs: 2_500,
    });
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
      verifier: { verify: async () => ({ ...verified, session }) },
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
      const guard = makeGuard({ limiter: rateLimiter(calls) });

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

  it.each([
    'access_token',
    'accesstoken',
    'authorization',
    'token',
    'ACCESS_TOKEN',
  ])(
    'rejects the forbidden %s parameter in query and cookies',
    async (name) => {
      const guard = makeGuard();
      const source = { [name]: 'compact.token.value' };

      for (const request of [
        {
          headers: { authorization: 'Bearer compact.token.value' },
          query: source,
        },
        {
          headers: { authorization: 'Bearer compact.token.value' },
          cookies: source,
        },
      ]) {
        await expect(guard.canActivate(context(request))).rejects.toMatchObject(
          {
            code: 'AUTH_USER_ACCESS_TOKEN_INVALID',
            httpStatus: 401,
          },
        );
      }
    },
  );

  it('admits an unrelated query parameter beside the bearer token', async () => {
    const guard = makeGuard();

    await expect(
      guard.canActivate(
        context({
          headers: { authorization: 'Bearer compact.token.value' },
          query: { page: '2' },
        }),
      ),
    ).resolves.toBe(true);
  });

  it('checks forbidden parameter names without allocating an Object.keys array', async () => {
    const query = { token: 'compact.token.value' };
    const keys = jest.spyOn(Object, 'keys');
    try {
      await expect(
        makeGuard().canActivate(
          context({
            headers: { authorization: 'Bearer compact.token.value' },
            query,
          }),
        ),
      ).rejects.toMatchObject({ code: 'AUTH_USER_ACCESS_TOKEN_INVALID' });
      expect(keys.mock.calls.some(([source]) => source === query)).toBe(false);
    } finally {
      keys.mockRestore();
    }
  });

  it.each([
    ['no separator', 'compacttokenvalue'],
    ['one separator', 'compact.token'],
    ['three separators', 'compact.token.value.extra'],
  ])('rejects a token with %s before verification', async (_label, token) => {
    const verify = jest.fn(async () => verified);
    const guard = makeGuard({ verifier: { verify } });

    await expect(
      guard.canActivate(
        context({ headers: { authorization: `Bearer ${token}` } }),
      ),
    ).rejects.toMatchObject({
      code: 'AUTH_USER_ACCESS_TOKEN_INVALID',
      httpStatus: 401,
    });
    expect(verify).not.toHaveBeenCalled();
  });

  it('validates the three-part token shape without splitting on dots', async () => {
    const split = jest.spyOn(String.prototype, 'split');
    try {
      await expect(
        makeGuard().canActivate(
          context({ headers: { authorization: 'Bearer compact.token.value' } }),
        ),
      ).resolves.toBe(true);
      const separators: unknown[] = split.mock.calls.map((call) => call[0]);
      expect(separators).not.toContain('.');
    } finally {
      split.mockRestore();
    }
  });

  it('rejects a validly signed token when the durable account is no longer active', async () => {
    const calls: Parameters<AuthRateLimiterPort['consume']>[0][] = [];
    const guard = makeGuard({
      status: 'disabled',
      limiter: rateLimiter(calls),
    });

    await expect(
      guard.canActivate(
        context({ headers: { authorization: 'Bearer compact.token.value' } }),
      ),
    ).rejects.toMatchObject({
      code: 'AUTH_USER_ACCESS_TOKEN_INVALID',
      httpStatus: 401,
    });
    // ADR-0229: the unit is spent before the status read, so a refused request costs one.
    expect(calls).toHaveLength(1);
  });

  it('rejects a validly signed token whose account no longer exists', async () => {
    const state = createInMemoryAuthState();
    const calls: Parameters<AuthRateLimiterPort['consume']>[0][] = [];
    const guard = new UserAccessJwtGuard(
      { verify: async () => verified },
      new InMemoryUserAccountAdapter(state),
      new InMemoryUserAccessTokenRevocationAdapter(),
      DPOP_OFF_POLICY,
      rateLimiter(calls),
      unboundedUserAccessVerificationAdmission(),
    );

    await expect(
      guard.canActivate(
        context({ headers: { authorization: 'Bearer compact.token.value' } }),
      ),
    ).rejects.toMatchObject({
      code: 'AUTH_USER_ACCESS_TOKEN_INVALID',
      httpStatus: 401,
    });
    expect(calls).toHaveLength(1);
  });

  it('rejects a JWT found in durable revocation state', async () => {
    const calls: Parameters<AuthRateLimiterPort['consume']>[0][] = [];
    const revocations = new InMemoryUserAccessTokenRevocationAdapter();
    await revocations.revoke({
      issuer: verified.issuer,
      jti: verified.jti,
      effectiveExpiresAt: verified.validUntil,
    });
    const guard = makeGuard({
      revocations,
      limiter: rateLimiter(calls),
    });

    await expect(
      guard.canActivate(
        context({ headers: { authorization: 'Bearer compact.token.value' } }),
      ),
    ).rejects.toMatchObject({
      code: 'AUTH_USER_ACCESS_TOKEN_INVALID',
      httpStatus: 401,
    });
    // A revoked token is a verified credential, so ADR-0229 spends its unit first.
    expect(calls).toHaveLength(1);
  });

  it('spends at most once for a remembered revoked token and preserves the sibling allowance', async () => {
    const revokedToken = 'revoked.token.value';
    const siblingToken = 'sibling.token.value';
    const revoked = { ...verified, jti: 'revoked-jti' };
    const sibling = { ...verified, jti: 'sibling-jti' };
    let statusReads = 0;
    let revocationReads = 0;
    let spends = 0;
    const guard = new UserAccessJwtGuard(
      {
        verify: async (token) => (token === revokedToken ? revoked : sibling),
      },
      {
        findUserAccountStatus: async () => {
          statusReads += 1;
          return 'active';
        },
      },
      {
        revoke: async () => undefined,
        isRevoked: async ({ jti }) => {
          revocationReads += 1;
          return jti === revoked.jti;
        },
        listActiveRevocations: async () => [],
      },
      DPOP_OFF_POLICY,
      {
        check: async () => ({ allowed: true }),
        consume: async (input) => {
          spends += 1;
          return spends <= input.limit
            ? { allowed: true }
            : { allowed: false, retryAfterMs: 60_000 };
        },
      },
      unboundedUserAccessVerificationAdmission(),
    );

    for (let attempt = 0; attempt < 5; attempt += 1) {
      await expect(
        guard.canActivate(
          context({
            headers: { authorization: `Bearer ${revokedToken}` },
          }),
        ),
      ).rejects.toMatchObject({
        code: 'AUTH_USER_ACCESS_TOKEN_INVALID',
        httpStatus: 401,
      });
    }

    expect({ statusReads, revocationReads, spends }).toEqual({
      statusReads: 1,
      revocationReads: 1,
      spends: 1,
    });

    for (let attempt = 0; attempt < 119; attempt += 1) {
      await guard.canActivate(
        context({
          headers: { authorization: `Bearer ${siblingToken}` },
        }),
      );
    }
    await expect(
      guard.canActivate(
        context({
          headers: { authorization: `Bearer ${siblingToken}` },
        }),
      ),
    ).rejects.toMatchObject({ code: 'RATE_LIMITED', httpStatus: 429 });

    expect({ statusReads, revocationReads, spends }).toEqual({
      statusReads: 120,
      revocationReads: 120,
      spends: 121,
    });
  });

  it('does not spend the budget when token verification fails', async () => {
    const calls: Parameters<AuthRateLimiterPort['consume']>[0][] = [];
    const guard = makeGuard({
      verifier: {
        verify: async () => {
          throw new Error('invalid signature');
        },
      },
      limiter: rateLimiter(calls),
    });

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
    const guard = makeGuard({
      revocations,
      limiter: rateLimiter(calls),
    });

    await expect(
      guard.canActivate(
        context({ headers: { authorization: 'Bearer compact.token.value' } }),
      ),
    ).rejects.toMatchObject({
      code: 'DATABASE_UNAVAILABLE',
      httpStatus: 503,
      retryable: true,
    });
    expect(calls).toHaveLength(1);
  });

  it.each<[string, { status?: 'disabled'; revoked?: true }]>([
    ['disabled account', { status: 'disabled' }],
    ['revoked token', { revoked: true }],
  ])(
    'answers an over-budget %s with 429, because ADR-0229 spends before the read that would refuse it',
    async (_label, { status, revoked }) => {
      const revocations = new InMemoryUserAccessTokenRevocationAdapter();
      if (revoked) {
        await revocations.revoke({
          issuer: verified.issuer,
          jti: verified.jti,
          effectiveExpiresAt: verified.validUntil,
        });
      }
      const guard = makeGuard({
        ...(status === undefined ? {} : { status }),
        revocations,
        limiter: rateLimiter([], false),
      });

      await expect(
        guard.canActivate(
          context({ headers: { authorization: 'Bearer compact.token.value' } }),
        ),
      ).rejects.toMatchObject({ code: 'RATE_LIMITED', httpStatus: 429 });
    },
  );

  it('bounds authoritative reads for requests the budget refuses', async () => {
    let statusReads = 0;
    let revocationReads = 0;
    let verifications = 0;
    let consumes = 0;
    const guard = new UserAccessJwtGuard(
      {
        verify: async () => {
          verifications += 1;
          return verified;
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
      DPOP_OFF_POLICY,
      {
        check: async () => ({ allowed: true }),
        consume: async (input) => {
          consumes += 1;
          return consumes <= input.limit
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
          context({ headers: { authorization: 'Bearer compact.token.value' } }),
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
      statusReads,
      revocationReads,
      consumes,
    }).toEqual({
      accepted: 120,
      rateLimited: 5,
      verifications: 125,
      statusReads: 120,
      revocationReads: 120,
      consumes: 125,
    });
  });
});
