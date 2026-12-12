import { unboundedUserAccessVerificationAdmission } from '@/modules/auth/testing/stubs/unbounded-user-access-verification-admission';
import type { ExecutionContext } from '@nestjs/common';

import type { AuthRateLimiterPort } from '@/modules/auth/rate-limit/application/auth-rate-limiter.port';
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

import { UserAccessJwtGuard } from '@/modules/auth/web-sessions/presentation/guards/user-access-jwt.guard';

export const ISSUER = 'https://api.test.aihub.example.com';
export const TOKEN = 'compact.token.value';

export const webSession = {
  kind: 'web',
  id: 'wss_01J00000000000000000000000',
} as const;
export const webToken: VerifiedUserAccessToken = {
  userId: 'usr_01J00000000000000000000000',
  issuer: ISSUER,
  jti: 'jti_01',
  validUntil: new Date(Date.now() + 960_000),
  session: webSession,
  jkt: 'bound-thumbprint',
};
export const unboundWebToken: VerifiedUserAccessToken = {
  userId: webToken.userId,
  issuer: ISSUER,
  jti: 'jti_02',
  validUntil: webToken.validUntil,
  session: webSession,
};
export const refreshToken: VerifiedUserAccessToken = {
  userId: webToken.userId,
  issuer: ISSUER,
  jti: 'jti_03',
  validUntil: webToken.validUntil,
  session: { kind: 'refresh', id: 'rfs_01J00000000000000000000000' },
};

export function context(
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

export function requestWith(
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

export function setup(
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
    unboundedUserAccessVerificationAdmission(),
  );
  return { guard, seen, uses, response: { header: jest.fn() } };
}
