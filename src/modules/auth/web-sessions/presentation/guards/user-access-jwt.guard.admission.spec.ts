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
import { UserAccessVerificationAdmission } from '@/modules/auth/web-sessions/application/access-token/user-access-verification-admission';
import { UserAccessJwtGuard } from './user-access-jwt.guard';

const VALID = 'valid.user.access';
const FORGED = 'forged.user.access';

const verified: VerifiedUserAccessToken = {
  userId: 'usr_01J00000000000000000000000',
  issuer: 'https://api.test.aihub.example.com',
  jti: 'jti_01',
  validUntil: new Date(Date.now() + 960_000),
  jkt: 'bound-thumbprint',
};

function context(request: Record<string, unknown>): ExecutionContext {
  return {
    switchToHttp: () => ({
      getRequest: () => request,
      getResponse: () => ({ header: jest.fn() }),
    }),
  } as unknown as ExecutionContext;
}

function request(
  ip: string,
  token: string,
  scheme = 'Bearer',
): Record<string, unknown> {
  return {
    ip,
    method: 'GET',
    protocol: 'https',
    host: 'api.test.aihub.example.com',
    url: '/v1/me',
    headers: { authorization: `${scheme} ${token}`, dpop: 'proof' },
  };
}

function setup({
  attemptsPerCallerGroup = 3,
  maxInFlight = 10,
  verify = async (token: string) => {
    if (token === VALID) return verified;
    throw new Error('signature verification failed');
  },
  dpop = { mode: 'off', verifier: { verify: async () => undefined } },
  limiter,
}: {
  attemptsPerCallerGroup?: number;
  maxInFlight?: number;
  verify?: UserAccessTokenVerifierPort['verify'];
  dpop?: DpopGuardPolicy;
  limiter?: AuthRateLimiterPort;
} = {}) {
  const state = createInMemoryAuthState();
  seedAccount(state, {
    userId: verified.userId,
    email: 'person@example.com',
    passwordHash: '$argon2id$fake',
    status: 'active',
  });
  const verifierStarts: string[] = [];
  const spends: Parameters<AuthRateLimiterPort['consume']>[0][] = [];
  const admission = new UserAccessVerificationAdmission(
    {
      attemptsPerCallerGroup,
      windowMs: 60_000,
      maxInFlight,
      maxCallerGroups: 100,
    },
    () => 1_000,
  );
  const guard = new UserAccessJwtGuard(
    {
      verify: (token) => {
        verifierStarts.push(token);
        return verify(token);
      },
    },
    new InMemoryUserAccountAdapter(state),
    new InMemoryUserAccessTokenRevocationAdapter(),
    dpop,
    limiter ?? {
      check: async () => ({ allowed: true }),
      consume: async (input) => {
        spends.push(input);
        return { allowed: true };
      },
    },
    admission,
  );
  return { guard, verifierStarts, spends };
}

async function refusal(promise: Promise<unknown>): Promise<AppError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof AppError) return error;
  }
  throw new Error('expected an AppError refusal');
}

describe('UserAccessJwtGuard pre-verification admission', () => {
  it('charges each forged attempt before verifying and stops calling the verifier once the address is exhausted', async () => {
    const { guard, verifierStarts } = setup();

    const codes: string[] = [];
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const error = await refusal(
        guard.canActivate(context(request('203.0.113.7', FORGED))),
      );
      codes.push(error.code);
    }

    expect(codes).toEqual([
      'AUTH_USER_ACCESS_TOKEN_INVALID',
      'AUTH_USER_ACCESS_TOKEN_INVALID',
      'AUTH_USER_ACCESS_TOKEN_INVALID',
      'RATE_LIMITED',
      'RATE_LIMITED',
    ]);
    expect(verifierStarts).toHaveLength(3);
    await expect(
      refusal(guard.canActivate(context(request('203.0.113.7', VALID)))),
    ).resolves.toMatchObject({
      code: 'RATE_LIMITED',
      httpStatus: 429,
      retryAfterMs: 60_000,
    });
    expect(verifierStarts).toHaveLength(3);
    await expect(
      guard.canActivate(context(request('198.51.100.20', VALID))),
    ).resolves.toBe(true);
  });

  it('keeps refusing forged attempts when Redis is down, because admission never touches the limiter', async () => {
    const redisDown = async (): Promise<never> => {
      throw new Error('redis unavailable');
    };
    const { guard, verifierStarts } = setup({
      limiter: { check: redisDown, consume: redisDown },
    });

    const codes: string[] = [];
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const error = await refusal(
        guard.canActivate(context(request('203.0.113.7', FORGED))),
      );
      codes.push(error.code);
    }

    expect(codes).toEqual([
      'AUTH_USER_ACCESS_TOKEN_INVALID',
      'AUTH_USER_ACCESS_TOKEN_INVALID',
      'AUTH_USER_ACCESS_TOKEN_INVALID',
      'RATE_LIMITED',
    ]);
    expect(verifierStarts).toHaveLength(3);
  });

  it('groups an IPv6 caller by its /64, so rotating the interface identifier earns no new budget', async () => {
    const { guard, verifierStarts } = setup({ attemptsPerCallerGroup: 1 });

    await refusal(
      guard.canActivate(context(request('2001:db8:1:2::a', FORGED))),
    );
    await expect(
      refusal(guard.canActivate(context(request('2001:db8:1:2::b', FORGED)))),
    ).resolves.toMatchObject({ code: 'RATE_LIMITED' });
    expect(verifierStarts).toHaveLength(1);
  });

  it('refuses with 503 instead of queueing a verification beyond the in-flight cap', async () => {
    let release = (): void => undefined;
    const pending = new Promise<VerifiedUserAccessToken>((resolve) => {
      release = () => resolve(verified);
    });
    const { guard, verifierStarts } = setup({
      maxInFlight: 1,
      verify: () => pending,
    });

    const first = guard.canActivate(context(request('192.0.2.1', VALID)));
    await expect(
      refusal(guard.canActivate(context(request('192.0.2.2', VALID)))),
    ).resolves.toMatchObject({
      code: 'SERVICE_OVERLOADED',
      httpStatus: 503,
      retryable: true,
    });
    expect(verifierStarts).toHaveLength(1);

    release();
    await expect(first).resolves.toBe(true);
    await expect(
      guard.canActivate(context(request('192.0.2.2', VALID))),
    ).resolves.toBe(true);
  });

  it('lets valid tokens behind one address pass far beyond the pre-verification budget, still spending the user budget', async () => {
    const { guard, verifierStarts, spends } = setup();

    for (let call = 0; call < 10; call += 1) {
      await expect(
        guard.canActivate(context(request('192.0.2.50', VALID))),
      ).resolves.toBe(true);
    }

    expect(verifierStarts).toHaveLength(10);
    expect(spends).toHaveLength(10);
    expect(spends.every((spend) => spend.scope === 'bearer_user')).toBe(true);
  });

  it('keeps the attempt charged when the DPoP proof is refused', async () => {
    const { guard, verifierStarts } = setup({
      attemptsPerCallerGroup: 1,
      dpop: {
        mode: 'verify',
        verifier: {
          verify: async () => {
            throw new AppError({
              code: 'AUTH_USER_ACCESS_TOKEN_INVALID',
              message: 'User access token is invalid',
              retryable: false,
            });
          },
        },
      },
    });

    await refusal(
      guard.canActivate(context(request('192.0.2.60', VALID, 'DPoP'))),
    );
    await expect(
      refusal(guard.canActivate(context(request('192.0.2.60', VALID, 'DPoP')))),
    ).resolves.toMatchObject({ code: 'RATE_LIMITED' });
    expect(verifierStarts).toHaveLength(1);
  });

  it('keeps the in-flight slot occupied while DPoP proof verification is running', async () => {
    let proofStarted = (): void => undefined;
    const inProof = new Promise<void>((resolve) => {
      proofStarted = resolve;
    });
    let releaseProof = (): void => undefined;
    const proofDone = new Promise<void>((resolve) => {
      releaseProof = resolve;
    });
    const { guard, verifierStarts } = setup({
      maxInFlight: 1,
      dpop: {
        mode: 'verify',
        verifier: {
          verify: async () => {
            proofStarted();
            await proofDone;
          },
        },
      },
    });

    const first = guard.canActivate(
      context(request('192.0.2.70', VALID, 'DPoP')),
    );
    await inProof;

    await expect(
      refusal(guard.canActivate(context(request('192.0.2.71', VALID)))),
    ).resolves.toMatchObject({
      code: 'SERVICE_OVERLOADED',
      httpStatus: 503,
      retryable: true,
    });
    expect(verifierStarts).toHaveLength(1);

    releaseProof();
    await expect(first).resolves.toBe(true);
    await expect(
      guard.canActivate(context(request('192.0.2.71', VALID))),
    ).resolves.toBe(true);
  });

  it('frees the in-flight slot once DPoP crypto finishes while keeping the caller budget held until replay clears', async () => {
    let replayStarted = (): void => undefined;
    const inReplay = new Promise<void>((resolve) => {
      replayStarted = resolve;
    });
    let releaseReplay = (): void => undefined;
    const replayDone = new Promise<void>((resolve) => {
      releaseReplay = resolve;
    });
    const { guard } = setup({
      attemptsPerCallerGroup: 1,
      maxInFlight: 1,
      dpop: {
        mode: 'verify',
        verifier: {
          verify: async (_input, onCryptoFinished) => {
            onCryptoFinished?.();
            replayStarted();
            await replayDone;
          },
        },
      },
    });

    const first = guard.canActivate(
      context(request('192.0.2.80', VALID, 'DPoP')),
    );
    await inReplay;

    await expect(
      guard.canActivate(context(request('192.0.2.81', VALID))),
    ).resolves.toBe(true);
    await expect(
      refusal(guard.canActivate(context(request('192.0.2.80', VALID)))),
    ).resolves.toMatchObject({ code: 'RATE_LIMITED', httpStatus: 429 });

    releaseReplay();
    await expect(first).resolves.toBe(true);
    await expect(
      guard.canActivate(context(request('192.0.2.80', VALID))),
    ).resolves.toBe(true);
  });

  it('frees the in-flight slot when DPoP proof verification fails without invoking onCryptoFinished', async () => {
    const { guard } = setup({
      maxInFlight: 1,
      dpop: {
        mode: 'verify',
        verifier: {
          verify: async () => {
            throw new AppError({
              code: 'AUTH_USER_ACCESS_TOKEN_INVALID',
              message: 'User access token is invalid',
              retryable: false,
            });
          },
        },
      },
    });

    await expect(
      refusal(guard.canActivate(context(request('192.0.2.90', VALID, 'DPoP')))),
    ).resolves.toMatchObject({ code: 'AUTH_USER_ACCESS_TOKEN_INVALID' });
    await expect(
      guard.canActivate(context(request('192.0.2.91', VALID))),
    ).resolves.toBe(true);
  });
});
