import type { AuthSecurityEvent } from '@/modules/auth/shared/application/auth-security-event.port';
import { InMemoryVerificationTokenAdapter } from '@/modules/auth/testing/in-memory/in-memory-verification-token.adapter';
import {
  EMAIL,
  NOW,
  issuedToken,
  localAuth,
} from '@/modules/auth/testing/local-credentials.spec-support';
import type { IssuedRefreshToken } from '@/modules/auth/web-sessions/application/refresh/refresh-token.port';
import { signInFromVerification } from './verification-sign-in';

const BINDING = 'b'.repeat(43);
const PASSWORD = 'correct horse battery';

async function pendingVerification() {
  const context = localAuth({ requireVerificationPassword: true });
  await context.registration.register(
    { email: EMAIL, username: 'person_01', password: PASSWORD },
    '203.0.113.7',
    BINDING,
  );
  return { ...context, rawToken: issuedToken(context.tokenIssuer.issued) };
}

function ports(context: Awaited<ReturnType<typeof pendingVerification>>) {
  return {
    store: new InMemoryVerificationTokenAdapter(context.state),
    tokens: context.tokenIssuer,
    passwordHasher: context.hasher,
    clock: context.clock,
    securityEvents: {
      record: (event: AuthSecurityEvent) => context.securityEvents.push(event),
    },
    enforceRateLimit: jest.fn(async () => undefined),
  };
}

function refreshSession(
  now: Date,
  issue: (userId: string) => Promise<unknown>,
) {
  const token: IssuedRefreshToken = {
    id: 'rft_01J00000000000000000000000',
    familyId: 'rfs_01J00000000000000000000000',
    raw: 'refresh-token',
    hash: 'hash:refresh-token',
    expiresAt: new Date(now.getTime() + 86_400_000),
  };
  return {
    signInSession: { kind: 'refresh' as const, token, issuedAt: now },
    issue,
  };
}

describe('signInFromVerification', () => {
  it('shares password proof, browser binding, single claim, and session issuance', async () => {
    const context = await pendingVerification();
    const dependencies = ports(context);
    const issue = jest.fn(async (userId: string) => ({ userId }));
    const prepareSession = jest.fn((now: Date) => refreshSession(now, issue));
    const input = {
      token: context.rawToken,
      browserBinding: BINDING,
      password: PASSWORD,
    };

    await expect(
      signInFromVerification(dependencies, input, prepareSession),
    ).resolves.toEqual({ userId: 'usr_in_memory_1' });
    await expect(
      signInFromVerification(dependencies, input, prepareSession),
    ).resolves.toBeUndefined();

    expect(dependencies.enforceRateLimit).toHaveBeenCalledTimes(2);
    expect(prepareSession).toHaveBeenCalledTimes(2);
    expect(issue).toHaveBeenCalledTimes(1);
    expect(context.state.refreshTokens.size).toBe(1);
    expect(context.securityEvents).toEqual([
      expect.objectContaining({ event: 'verification_sign_in' }),
    ]);
  });

  it('propagates a post-commit issuance failure without recording sign-in success', async () => {
    const context = await pendingVerification();
    const dependencies = ports(context);

    await expect(
      signInFromVerification(
        dependencies,
        {
          token: context.rawToken,
          browserBinding: BINDING,
          password: PASSWORD,
        },
        (now) =>
          refreshSession(now, async () => {
            throw new Error('access token issuer unavailable');
          }),
      ),
    ).rejects.toThrow('access token issuer unavailable');

    expect(context.state.refreshTokens.size).toBe(1);
    expect(
      [...context.state.verificationTokens.values()][0]?.signedInAt,
    ).toEqual(NOW);
    expect(context.securityEvents).toEqual([]);
  });
});
