import type { IdMinter } from '@/common/ids/prefixed-id';
import type { PasswordHasherPort } from '@/modules/auth/local-credentials/application/password-hasher.port';
import type { AuthMfaServicePort } from '@/modules/auth/mfa/application/auth-mfa-repository.port';
import type { AuthRateLimiterPort } from '@/modules/auth/rate-limit/application/auth-rate-limiter.port';
import type {
  AuthSecurityEvent,
  AuthSecurityEventRecorderPort,
} from '@/modules/auth/shared/application/auth-security-event.port';
import {
  createInMemoryAuthState,
  seedAccount,
} from '@/modules/auth/testing/in-memory/in-memory-auth.state';
import { InMemoryUserAccountAdapter } from '@/modules/auth/testing/in-memory/in-memory-user-account.adapter';
import { InMemoryVerificationTokenAdapter } from '@/modules/auth/testing/in-memory/in-memory-verification-token.adapter';
import { InMemoryWebSessionAdapter } from '@/modules/auth/testing/in-memory/in-memory-web-session.adapter';
import type { VerificationTokenPort } from '@/modules/auth/verification/application/verification-token.port';
import type {
  UserAccessSession,
  UserAccessTokenIssuerPort,
} from '@/modules/auth/web-sessions/application/access-token/user-access-token.port';
import type { WebSessionTokenIssuerPort } from './web-session-token.port';
import { WebSessionService } from './web-session.service';

const USER_ID = 'usr_01J00000000000000000000000';
const EMAIL = 'person@example.com';
const PASSWORD = 'correct horse battery';
const OLD_HASH = '$argon2id$v=19$m=8192,p=1,t=1$c2FsdA$aGFzaA';
const NEW_HASH = 'argon2:current:correct horse battery';
const NOW = new Date('2026-10-08T00:00:00.000Z');

class PasswordHasherFake implements PasswordHasherPort {
  async hash(): Promise<string> {
    return NEW_HASH;
  }

  needsRehash(hash: string): boolean {
    return hash === OLD_HASH;
  }

  async verify(): Promise<boolean> {
    return true;
  }
}

class LoginRateLimiterFake implements AuthRateLimiterPort {
  async check() {
    return { allowed: true };
  }

  async consume() {
    return { allowed: true };
  }
}

class LoginMfaFake implements AuthMfaServicePort {
  constructor(
    private readonly result: Awaited<
      ReturnType<AuthMfaServicePort['loginProof']>
    >,
  ) {}

  async loginProof() {
    return this.result;
  }

  async readRecoveryCodeStatus(): Promise<never> {
    throw new Error('unused');
  }

  async regenerateRecoveryCodes(): Promise<never> {
    throw new Error('unused');
  }

  async beginEnrollment() {
    return { secret: 'secret', otpauthUri: 'otpauth://totp/AIHUB:test' };
  }

  async confirmEnrollment() {
    return [];
  }

  async removeFactor(): Promise<void> {}
}

class WebSessionTokenFake implements WebSessionTokenIssuerPort {
  issue(now: Date) {
    return {
      raw: 'web-session-token',
      hash: 'web-session-token-hash',
      expiresAt: new Date(now.getTime() + 86_400_000),
    };
  }

  hash(raw: string): string {
    return `hash:${raw}`;
  }
}

class VerificationTokenFake implements VerificationTokenPort {
  issue(now: Date) {
    return {
      id: 'evt_01J00000000000000000000000',
      raw: 'verification-token',
      hash: this.hash('verification-token'),
      expiresAt: new Date(now.getTime() + 86_400_000),
    };
  }

  hash(raw: string): string {
    return `hash:${raw}`;
  }
}

class UserAccessTokenIssuerFake implements UserAccessTokenIssuerPort {
  lastSession: UserAccessSession | undefined;
  proofKeyJkt: string | undefined;

  async issue(_userId: string, session?: UserAccessSession) {
    this.lastSession = session;
    return {
      token: 'user-access-token',
      expiresIn: 900,
      ...(this.proofKeyJkt === undefined
        ? {}
        : { proofKeyJkt: this.proofKeyJkt }),
    };
  }
}

function harness(
  mfaResult: Awaited<ReturnType<AuthMfaServicePort['loginProof']>> = {
    kind: 'none',
  },
) {
  const state = createInMemoryAuthState();
  seedAccount(state, { userId: USER_ID, email: EMAIL, passwordHash: OLD_HASH });
  const userAccounts = new InMemoryUserAccountAdapter(state);
  const webSessions = new InMemoryWebSessionAdapter(state);
  const updatePasswordHash = jest.spyOn(userAccounts, 'updatePasswordHash');
  const createWebSession = jest.spyOn(webSessions, 'createWebSession');
  const bindProofKey = jest.spyOn(webSessions, 'bindWebSessionProofKey');
  const passwordHasher = new PasswordHasherFake();
  const accessTokens = new UserAccessTokenIssuerFake();
  const securityEvents: AuthSecurityEvent[] = [];
  const securityEventRecorder: AuthSecurityEventRecorderPort = {
    record(event) {
      securityEvents.push(event);
    },
  };
  const service = new WebSessionService(
    webSessions,
    {
      sessionTokens: new WebSessionTokenFake(),
      accessTokens,
      newSessionId: (() => 'wss_01J00000000000000000000000') satisfies IdMinter,
    },
    { userAccounts, passwordHasher, rateLimiter: new LoginRateLimiterFake() },
    { now: () => NOW },
    {
      store: new InMemoryVerificationTokenAdapter(state),
      tokens: new VerificationTokenFake(),
    },
    new LoginMfaFake(mfaResult),
    securityEventRecorder,
  );

  return {
    service,
    state,
    passwordHasher,
    accessTokens,
    createWebSession,
    bindProofKey,
    updatePasswordHash,
    securityEvents,
  };
}

describe('WebSessionService.createWebSession password hash upgrade', () => {
  it('upgrades a legacy hash after MFA and uses the new hash to create the session', async () => {
    const test = harness();

    await expect(
      test.service.createWebSession(
        { email: EMAIL, password: PASSWORD },
        '203.0.113.7',
      ),
    ).resolves.toMatchObject({ kind: 'created' });

    expect(test.updatePasswordHash).toHaveBeenCalledWith({
      userId: USER_ID,
      expectedPasswordHash: OLD_HASH,
      passwordHash: NEW_HASH,
      now: NOW,
    });
    expect(test.createWebSession).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: USER_ID,
        expectedPasswordHash: NEW_HASH,
      }),
    );
    expect(test.state.accounts.get(USER_ID)?.passwordHash).toBe(NEW_HASH);
  });

  it('does not upgrade or create a session when the password is incorrect', async () => {
    const test = harness();
    jest.spyOn(test.passwordHasher, 'verify').mockResolvedValue(false);

    await expect(
      test.service.createWebSession(
        { email: EMAIL, password: PASSWORD },
        '203.0.113.7',
      ),
    ).rejects.toMatchObject({ code: 'AUTH_CREDENTIALS_INVALID' });

    expect(test.securityEvents).toEqual([
      {
        event: 'login_failed',
        userAccountId: USER_ID,
        occurredAt: NOW,
      },
    ]);

    expect(test.updatePasswordHash).not.toHaveBeenCalled();
    expect(test.createWebSession).not.toHaveBeenCalled();
    expect(test.state.accounts.get(USER_ID)?.passwordHash).toBe(OLD_HASH);
  });

  it('does not upgrade or create a session while MFA is required', async () => {
    const test = harness({ kind: 'required' });

    await expect(
      test.service.createWebSession(
        { email: EMAIL, password: PASSWORD },
        '203.0.113.7',
      ),
    ).resolves.toEqual({ kind: 'mfa-required' });

    expect(test.updatePasswordHash).not.toHaveBeenCalled();
    expect(test.createWebSession).not.toHaveBeenCalled();
    expect(test.state.accounts.get(USER_ID)?.passwordHash).toBe(OLD_HASH);
  });

  it('counts invalid MFA through the shared credential rejection path', async () => {
    const test = harness({ kind: 'invalid' });

    await expect(
      test.service.createWebSession(
        { email: EMAIL, password: PASSWORD, mfa_code: 'bad' },
        '203.0.113.7',
      ),
    ).rejects.toMatchObject({ code: 'AUTH_CREDENTIALS_INVALID' });

    expect(test.state.webSessions.size).toBe(0);
    expect(test.updatePasswordHash).not.toHaveBeenCalled();
    expect(test.securityEvents).toEqual([
      { event: 'login_failed', userAccountId: USER_ID, occurredAt: NOW },
    ]);
  });

  it('fails closed when persisting the upgraded hash fails', async () => {
    const test = harness();
    test.updatePasswordHash.mockRejectedValue(new Error('storage unavailable'));

    await expect(
      test.service.createWebSession(
        { email: EMAIL, password: PASSWORD },
        '203.0.113.7',
      ),
    ).rejects.toMatchObject({ code: 'AUTH_WEB_SESSION_UNAVAILABLE' });

    expect(test.createWebSession).not.toHaveBeenCalled();
    expect(test.state.accounts.get(USER_ID)?.passwordHash).toBe(OLD_HASH);
  });
});

describe('WebSessionService verification sign-in failures', () => {
  it.each([
    { scenario: 'wrong password', password: 'wrong password' },
    { scenario: 'missing password', password: undefined },
  ])(
    'records login_failed with the known account ID for $scenario',
    async ({ password }) => {
      const test = harness();
      test.state.accounts.get(USER_ID)!.status = 'pending_verification';
      test.state.verificationTokens.set('hash:verification-token', {
        tokenId: 'evt_test',
        userId: USER_ID,
        expiresAt: new Date(NOW.getTime() + 86_400_000),
        browserBindingHash: undefined,
        consumedAt: undefined,
        consumedReason: undefined,
        signedInAt: undefined,
        requiresPassword: true,
        passwordFailures: 0,
      });
      jest.spyOn(test.passwordHasher, 'verify').mockResolvedValue(false);

      await expect(
        test.service.createWebSessionFromVerification({
          token: 'verification-token',
          browserBinding: undefined,
          password,
        }),
      ).rejects.toMatchObject({ code: 'AUTH_VERIFICATION_PASSWORD_INVALID' });

      expect(test.securityEvents).toEqual([
        { event: 'login_failed', userAccountId: USER_ID, occurredAt: NOW },
      ]);
    },
  );

  it('shares the bound claim and issues at most one Web Session', async () => {
    const test = harness();
    const binding = 'b'.repeat(43);
    test.state.accounts.get(USER_ID)!.status = 'pending_verification';
    test.state.verificationTokens.set('hash:verification-token', {
      tokenId: 'evt_test',
      userId: USER_ID,
      expiresAt: new Date(NOW.getTime() + 86_400_000),
      browserBindingHash: `hash:${binding}`,
      consumedAt: undefined,
      consumedReason: undefined,
      signedInAt: undefined,
      requiresPassword: true,
      passwordFailures: 0,
    });
    const input = {
      token: 'verification-token',
      browserBinding: binding,
      password: PASSWORD,
    };

    await expect(
      test.service.createWebSessionFromVerification(input),
    ).resolves.toEqual({
      token: 'web-session-token',
      expiresAt: new Date(NOW.getTime() + 86_400_000),
    });
    await expect(
      test.service.createWebSessionFromVerification(input),
    ).resolves.toBeUndefined();

    expect(test.state.webSessions.size).toBe(1);
    expect(test.securityEvents).toEqual([
      {
        event: 'verification_sign_in',
        userAccountId: USER_ID,
        occurredAt: NOW,
      },
    ]);
  });
});

describe('WebSessionService access token session identity', () => {
  it('issues a Web Session access token carrying the durable session id', async () => {
    const test = harness();
    const sessionId = 'wss_01J00000000000000000000000';
    test.state.webSessions.set('hash:web-session-token', {
      sessionId,
      userId: USER_ID,
      tokenHash: 'hash:web-session-token',
      createdAt: NOW,
      expiresAt: new Date(NOW.getTime() + 86_400_000),
      lastRenewedAt: NOW,
      revokedAt: undefined,
    });

    await expect(
      test.service.exchangeWebSession(
        { token: 'web-session-token' },
        '203.0.113.7',
      ),
    ).resolves.toMatchObject({ token: 'user-access-token' });

    expect(test.accessTokens.lastSession).toEqual({
      kind: 'web',
      id: sessionId,
    });
    expect(test.securityEvents).toEqual([]);
  });

  it('claims a proof key only on the first exchange of a session', async () => {
    const test = harness();
    test.accessTokens.proofKeyJkt = 'A'.repeat(43);
    test.state.webSessions.set('hash:web-session-token', {
      sessionId: 'wss_01J00000000000000000000000',
      userId: USER_ID,
      tokenHash: 'hash:web-session-token',
      createdAt: NOW,
      expiresAt: new Date(NOW.getTime() + 86_400_000),
      lastRenewedAt: NOW,
      revokedAt: undefined,
    });
    const exchange = async () =>
      test.service.exchangeWebSession(
        { token: 'web-session-token' },
        '203.0.113.7',
      );

    await exchange();
    await expect(exchange()).resolves.toMatchObject({
      proofKeyJkt: 'A'.repeat(43),
    });

    expect(test.bindProofKey).toHaveBeenCalledTimes(1);
  });
});
