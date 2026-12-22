import {
  EMAIL,
  LEGACY_PASSWORD_HASH,
  NOW,
  USER_ID,
  localAuth,
  seedActiveAccount,
} from '@/modules/auth/testing/local-credentials.spec-support';
import { signInWithPassword } from './password-sign-in';

function signInPorts(context: ReturnType<typeof localAuth>) {
  return {
    credentials: {
      userAccounts: context.userAccounts,
      passwordHasher: context.hasher,
      rateLimiter: context.limiter,
    },
    mfa: context.mfa,
    clock: context.clock,
    securityEvents: {
      record: (event: (typeof context.securityEvents)[number]) =>
        context.securityEvents.push(event),
    },
  };
}

describe('signInWithPassword', () => {
  it('shares MFA-required and invalid-MFA handling before session issuance', async () => {
    const context = localAuth();
    seedActiveAccount(context.state);
    const issue = jest.fn(async () => 'session');
    const ports = signInPorts(context);

    context.mfa.result = { kind: 'required' };
    await expect(
      signInWithPassword(
        ports,
        { email: EMAIL, password: 'correct horse battery' },
        '203.0.113.7',
        { issue },
      ),
    ).resolves.toEqual({ kind: 'mfa-required' });
    expect(issue).not.toHaveBeenCalled();

    context.mfa.result = { kind: 'invalid' };
    await expect(
      signInWithPassword(
        ports,
        { email: EMAIL, password: 'correct horse battery', mfa_code: 'bad' },
        '203.0.113.7',
        { issue },
      ),
    ).rejects.toMatchObject({ code: 'AUTH_CREDENTIALS_INVALID' });
    expect(issue).not.toHaveBeenCalled();
    expect(context.securityEvents).toEqual([
      expect.objectContaining({
        event: 'login_failed',
        userAccountId: USER_ID,
      }),
    ]);
  });

  it('upgrades a stale hash before issuing and auditing the session', async () => {
    const context = localAuth();
    seedActiveAccount(context.state, LEGACY_PASSWORD_HASH);
    const issue = jest.fn(async (credentials: { passwordHash: string }) => {
      expect(credentials.passwordHash).toBe('argon2:correct horse battery');
      return 'session';
    });

    await expect(
      signInWithPassword(
        signInPorts(context),
        { email: EMAIL, password: 'correct horse battery' },
        '203.0.113.7',
        { issue },
      ),
    ).resolves.toEqual({ kind: 'session', session: 'session' });

    expect(context.state.accounts.get(USER_ID)?.passwordHash).toBe(
      'argon2:correct horse battery',
    );
    expect(context.securityEvents).toEqual([
      { event: 'login_succeeded', userAccountId: USER_ID, occurredAt: NOW },
    ]);
  });

  it('does not report success when session issuance fails after its durable write', async () => {
    const context = localAuth();
    seedActiveAccount(context.state);
    const durableSessions: string[] = [];

    await expect(
      signInWithPassword(
        signInPorts(context),
        { email: EMAIL, password: 'correct horse battery' },
        '203.0.113.7',
        {
          issue: async () => {
            durableSessions.push(USER_ID);
            throw new Error('access token issuer unavailable');
          },
        },
      ),
    ).rejects.toThrow('access token issuer unavailable');

    expect(durableSessions).toEqual([USER_ID]);
    expect(context.securityEvents).toEqual([]);
  });
});
