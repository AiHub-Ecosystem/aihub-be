import { ulid } from 'ulid';

import { opaqueTokenIssuer } from '@/common/security/opaque-token-issuer';
import { PostgresUserAccountRepository } from '@/modules/auth/accounts/infrastructure/postgres-user-account.repository';
import { createEmailPayloadCipher } from '@/modules/auth/email-delivery/infrastructure/payload-cipher/email-payload-cipher';
import { PasswordChangeService } from '@/modules/auth/local-credentials/application/password-change/password-change.service';
import { LocalRegistrationService } from '@/modules/auth/local-credentials/application/registration/local-registration.service';
import { Argon2PasswordHasher } from '@/modules/auth/local-credentials/infrastructure/argon2-password.hasher';
import { PostgresPasswordChangeRepository } from '@/modules/auth/local-credentials/infrastructure/postgres-password-change.repository';
import type { AuthMfaServicePort } from '@/modules/auth/mfa/application/auth-mfa-repository.port';
import { ALLOW_ALL_AUTH_RATE_LIMITER } from '@/modules/auth/testing/stubs/allow-all-auth-rate-limiter';
import { PostgresVerificationTokenRepository } from '@/modules/auth/verification/infrastructure/postgres-verification-token.repository';
import type { UserAccessTokenIssuerPort } from '@/modules/auth/web-sessions/application/access-token/user-access-token.port';
import { WebSessionService } from '@/modules/auth/web-sessions/application/web-session.service';
import { CryptoRefreshToken } from '@/modules/auth/web-sessions/infrastructure/crypto-refresh-token';
import { JoseUserAccessTokenService } from '@/modules/auth/web-sessions/infrastructure/jose-user-access-token.service';
import { PostgresWebSessionRepository } from '@/modules/auth/web-sessions/infrastructure/postgres-web-session.repository';
import {
  createTestPool,
  resetIdentityTables,
  testDatabaseUrl,
} from '../../shared/database';
import { createDatabaseTestEmailOutbox } from '../../shared/email-outbox';
import {
  createPostgresAuthClient,
  withAuthDatabaseClock,
} from '../postgres-auth.client';

export const NOW = new Date('2026-12-04T00:00:00.000Z');
export const CHANGED_AT = new Date('2026-12-04T00:01:00.000Z');
export const DAY = 86_400_000;
export const BINDING = 'b'.repeat(43);
export const OLD_PASSWORD = 'the original password 2170';
export const NEW_PASSWORD = 'the replacement password 2170';

export async function passwordChangeVerificationFixture() {
  const pool = createTestPool();
  const clock = { value: CHANGED_AT, now: () => clock.value };
  const client = withAuthDatabaseClock(
    createPostgresAuthClient(testDatabaseUrl()),
    clock.now,
  );
  const hasher = new Argon2PasswordHasher();
  const oldHash = await hasher.hash(OLD_PASSWORD);
  const newHash = await hasher.hash(NEW_PASSWORD);
  const secrets = {
    currentKeyId: 'test-key',
    keys: { 'test-key': Buffer.alloc(32, 7).toString('base64') },
  };
  const cipher = createEmailPayloadCipher(secrets);
  const outbox = createDatabaseTestEmailOutbox(secrets);
  const refreshTokens = new CryptoRefreshToken();
  const verificationTokens = opaqueTokenIssuer('evt_', DAY);
  const webTokens = opaqueTokenIssuer('wbs_', DAY);
  const verification = new PostgresVerificationTokenRepository(client, outbox);
  const changes = new PostgresPasswordChangeRepository(client, outbox);
  const accounts = new PostgresUserAccountRepository(client, outbox);
  const credentials = {
    userAccounts: accounts,
    passwordHasher: hasher,
    rateLimiter: ALLOW_ALL_AUTH_RATE_LIMITER,
  };
  const key = process.env['AIHUB_TEST_USER_ACCESS_JWT_PRIVATE_KEY'];
  if (key === undefined)
    throw new Error('database lane signing key is missing');
  const accessTokens = new JoseUserAccessTokenService(
    {
      privateKeyPem: key,
      keyId: 'test-key',
      issuer: 'aihub-test',
      audience: 'aihub-test',
      expiresInSeconds: 900,
      clockSkewSeconds: 0,
    },
    () => Math.floor(clock.value.getTime() / 1000),
  );
  const securityEvents = { record: () => undefined };
  const unusedMfaOperation = async (): Promise<never> => {
    throw new Error('MFA login operations are not used by verification');
  };
  const mfa: AuthMfaServicePort = {
    loginProof: unusedMfaOperation,
    readRecoveryCodeStatus: unusedMfaOperation,
    regenerateRecoveryCodes: unusedMfaOperation,
    beginEnrollment: unusedMfaOperation,
    confirmEnrollment: unusedMfaOperation,
    removeFactor: unusedMfaOperation,
  };

  function browser(
    issuer: UserAccessTokenIssuerPort = accessTokens,
    requirePassword = false,
  ) {
    return new LocalRegistrationService(
      credentials,
      { count: async () => undefined },
      verification,
      verificationTokens,
      outbox,
      { accessTokens: issuer, refreshTokens },
      clock,
      requirePassword,
      securityEvents,
      { termsOfService: '2026-01-01-dev', privacyPolicy: '2026-01-01-dev' },
    );
  }

  function bff() {
    return new WebSessionService(
      new PostgresWebSessionRepository(client),
      {
        sessionTokens: webTokens,
        accessTokens,
        newSessionId: () => `wbs_${ulid()}`,
      },
      credentials,
      clock,
      { store: verification, tokens: verificationTokens },
      mfa,
      securityEvents,
    );
  }

  const passwordChange = new PasswordChangeService(
    accounts,
    hasher,
    ALLOW_ALL_AUTH_RATE_LIMITER,
    changes,
    clock,
  );

  async function verifyAccessToken(token: string) {
    jest.useFakeTimers({
      now: clock.value,
      doNotFake: [
        'hrtime',
        'nextTick',
        'performance',
        'queueMicrotask',
        'setImmediate',
        'clearImmediate',
        'setInterval',
        'clearInterval',
        'setTimeout',
        'clearTimeout',
      ],
    });
    try {
      return await accessTokens.verify(token);
    } finally {
      jest.useRealTimers();
    }
  }

  async function seed(requiresPassword = false) {
    const userId = `usr_${ulid()}`;
    const email = `${userId}@example.com`;
    await client.userAccount.create({
      data: {
        id: userId,
        username: `user-${userId.slice(4, 16).toLowerCase()}`,
        status: 'active',
        createdAt: NOW,
        updatedAt: NOW,
      },
    });
    await client.authIdentity.create({
      data: {
        id: `auth_${ulid()}`,
        userAccountId: userId,
        provider: 'password',
        canonicalEmail: email,
        passwordHash: oldHash,
        createdAt: NOW,
        updatedAt: NOW,
      },
    });
    const refresh = refreshTokens.issue(NOW);
    await client.refreshToken.create({
      data: {
        id: refresh.id,
        familyId: refresh.familyId,
        userAccountId: userId,
        tokenHash: refresh.hash,
        issuedAt: NOW,
        expiresAt: refresh.expiresAt,
      },
    });
    const web = webTokens.issue(NOW);
    await client.webSession.create({
      data: {
        id: web.id,
        userAccountId: userId,
        tokenHash: web.hash,
        createdAt: NOW,
        lastRenewedAt: NOW,
        expiresAt: web.expiresAt,
      },
    });
    const token = verificationTokens.issue(NOW);
    await client.emailVerificationToken.create({
      data: {
        id: token.id,
        userAccountId: userId,
        tokenHash: token.hash,
        expiresAt: token.expiresAt,
        createdAt: NOW,
        consumedAt: NOW,
        consumedReason: 'verified',
        browserBindingHash: verificationTokens.hash(BINDING),
        requiresPassword,
      },
    });
    return { userId, email, refresh, web, token };
  }

  function changeInput(target: Awaited<ReturnType<typeof seed>>) {
    return {
      userId: target.userId,
      expectedPasswordHash: oldHash,
      passwordHash: newHash,
      session: { kind: 'refresh' as const, id: target.refresh.familyId },
      now: CHANGED_AT,
      emailDelivery: {
        kind: 'password_changed_notification' as const,
        payload: { email: target.email },
        createdAt: CHANGED_AT,
      },
    };
  }

  return {
    pool,
    client,
    hasher,
    oldHash,
    newHash,
    cipher,
    outbox,
    clock,
    refreshTokens,
    verificationTokens,
    webTokens,
    verification,
    changes,
    seed,
    changeInput,
    browser,
    bff,
    passwordChange,
    accessTokens,
    verifyAccessToken,
  };
}

export type PasswordChangeVerificationFixture = Awaited<
  ReturnType<typeof passwordChangeVerificationFixture>
>;

/**
 * Shared lifecycle for the password-change verification specs: build the
 * fixture once, reset identity tables and rewind the clock before each test,
 * and close client and pool afterwards. The caller keeps its own `fixture`
 * binding via `assign` so existing spec bodies stay unchanged.
 */
export function installPasswordChangeVerificationLifecycle(
  assign: (fixture: PasswordChangeVerificationFixture) => void,
): void {
  let current: PasswordChangeVerificationFixture | undefined;
  beforeAll(async () => {
    current = await passwordChangeVerificationFixture();
    assign(current);
  });
  beforeEach(async () => {
    if (current === undefined) {
      throw new Error('password-change verification fixture not initialized');
    }
    await resetIdentityTables(current.pool);
    current.clock.value = CHANGED_AT;
  });
  afterAll(async () => {
    if (current === undefined) return;
    await current.client.close();
    await current.pool.end();
  });
}
