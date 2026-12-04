import { createHash, randomBytes } from 'node:crypto';

import { decodeJwt, exportPKCS8, generateKeyPair } from 'jose';
import type { Pool } from 'pg';
import { ulid } from 'ulid';

import {
  OPAQUE_TOKEN_BINDINGS,
  opaqueTokenIssuer,
} from '@/common/security/opaque-token-issuer';
import { PostgresUserAccountRepository } from '@/modules/auth/accounts/infrastructure/postgres-user-account.repository';
import type { EmailOutboxPort } from '@/modules/auth/email-delivery/application/email-outbox.port';
import { ARGON2ID_DUMMY_HASH } from '@/modules/auth/local-credentials/application/argon2id-parameters';
import { LocalRegistrationService } from '@/modules/auth/local-credentials/application/local-registration.service';
import type { PasswordChangeRepositoryPort } from '@/modules/auth/local-credentials/application/password-change-repository.port';
import { PostgresPasswordChangeRepository } from '@/modules/auth/local-credentials/infrastructure/postgres-password-change.repository';
import type { AuthMfaServicePort } from '@/modules/auth/mfa/application/auth-mfa-repository.port';
import type { AuthSecurityEventRecorderPort } from '@/modules/auth/shared/application/auth-security-event.port';
import { UNUSED_EMAIL_OUTBOX } from '@/modules/auth/testing/email-outbox.stub';
import type { ConsumeVerificationTokenInput } from '@/modules/auth/verification/application/verification-token-repository.port';
import { PostgresVerificationTokenRepository } from '@/modules/auth/verification/infrastructure/postgres-verification-token.repository';
import type { UserAccessTokenIssuerPort } from '@/modules/auth/web-sessions/application/user-access-token.port';
import { WEB_SESSION_POLICY } from '@/modules/auth/web-sessions/application/web-session-policy';
import { WebSessionService } from '@/modules/auth/web-sessions/application/web-session.service';
import { CryptoRefreshToken } from '@/modules/auth/web-sessions/infrastructure/crypto-refresh-token';
import { JoseUserAccessTokenService } from '@/modules/auth/web-sessions/infrastructure/jose-user-access-token.service';
import { PostgresRefreshSessionRepository } from '@/modules/auth/web-sessions/infrastructure/postgres-refresh-session.repository';
import { PostgresWebSessionRepository } from '@/modules/auth/web-sessions/infrastructure/postgres-web-session.repository';
import {
  createTestPool,
  resetIdentityTables,
  testDatabaseUrl,
} from '../shared/database';
import { racePausedFirst } from './pause-before-commit';
import {
  type PostgresAuthClient,
  createPostgresAuthClient,
} from './postgres-auth.client';

// ADR-0224: a successful password change cancels every unused Verification
// Sign-in capability, so an old token and its Signup Browser Binding can only
// acknowledge Email Verification afterwards.

const NOW = new Date('2026-12-01T00:00:00.000Z');
const CHANGED_AT = new Date(NOW.getTime() + 60_000);
const VERIFY_AT = new Date(NOW.getTime() + 120_000);
const DAY = 24 * 60 * 60 * 1000;
const IP = '203.0.113.7';
const STORED_PASSWORD_HASH = ARGON2ID_DUMMY_HASH;
const REPLACEMENT_PASSWORD_HASH = `${ARGON2ID_DUMMY_HASH}-replacement`;

let pool: Pool;
let client: PostgresAuthClient;
let verificationTokens: PostgresVerificationTokenRepository;
let refreshSessions: PostgresRefreshSessionRepository;

/** Accepts the password-change notice without storing it. */
const outbox: EmailOutboxPort & { failQueue: boolean } = {
  ...UNUSED_EMAIL_OUTBOX,
  failQueue: false,
  queue: async () => {
    if (outbox.failQueue) throw new Error('outbox is unavailable');
    return 'edr_not_stored';
  },
};

function sha256(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function randomSecret(): string {
  return randomBytes(32).toString('base64url');
}

interface Account {
  readonly userId: string;
  readonly email: string;
  readonly callerFamilyId: string;
  readonly callerWebSessionId: string;
}

async function seedAccount(): Promise<Account> {
  const userId = `usr_${ulid()}`;
  const email = `change-${userId.slice(4, 14).toLowerCase()}@example.com`;
  await pool.query(
    `INSERT INTO user_accounts (id, username, status, created_at, updated_at)
     VALUES ($1, $2, 'active', $3, $3)`,
    [userId, `user-${userId.slice(4, 16).toLowerCase()}`, NOW],
  );
  await pool.query(
    `INSERT INTO auth_identities (
       id, user_account_id, provider, canonical_email, password_hash,
       created_at, updated_at
     ) VALUES ($1, $2, 'password', $3, $4, $5, $5)`,
    [`auth_${ulid()}`, userId, email, STORED_PASSWORD_HASH, NOW],
  );
  const callerFamilyId = `rfs_${ulid()}`;
  await client.refreshToken.create({
    data: {
      id: `rft_${ulid()}`,
      familyId: callerFamilyId,
      userAccountId: userId,
      tokenHash: sha256(randomSecret()),
      issuedAt: NOW,
      expiresAt: new Date(NOW.getTime() + 30 * DAY),
    },
  });
  const callerWebSessionId = `wbs_${ulid()}`;
  await client.webSession.create({
    data: {
      id: callerWebSessionId,
      userAccountId: userId,
      tokenHash: sha256(randomSecret()),
      createdAt: NOW,
      lastRenewedAt: NOW,
      expiresAt: new Date(NOW.getTime() + 30 * DAY),
    },
  });
  return { userId, email, callerFamilyId, callerWebSessionId };
}

async function seedEnabledMfaFactor(userId: string): Promise<void> {
  await pool.query(
    `INSERT INTO user_mfa_factors (
       factor_id, user_account_id, secret_key_id, secret_ciphertext,
       status, created_at, updated_at
     ) VALUES ($1, $2, 'test-key', 'ciphertext', 'enabled', $3, $3)`,
    [`mfa_${ulid()}`, userId, NOW],
  );
}

interface VerifiedToken {
  readonly raw: string;
  /** The Signup Browser Binding cookie value of the browser that registered. */
  readonly binding: string;
}

/**
 * A token verified from another browser: the email is verified, and the bound
 * browser has not yet taken its Verification Sign-in.
 */
async function seedVerifiedToken(
  userId: string,
  options: {
    readonly requiresPassword?: boolean;
    readonly expiresAt?: Date;
    readonly signedInAt?: Date;
  } = {},
): Promise<VerifiedToken> {
  const token = { raw: randomSecret(), binding: randomSecret() };
  await pool.query(
    `INSERT INTO email_verification_tokens (
       id, user_account_id, token_hash, expires_at, consumed_at,
       consumed_reason, created_at, browser_binding_hash, requires_password,
       signed_in_at
     ) VALUES ($1, $2, $3, $4, $5, 'verified', $5, $6, $7, $8)`,
    [
      `evt_${ulid()}`,
      userId,
      sha256(token.raw),
      options.expiresAt ?? new Date(NOW.getTime() + DAY),
      NOW,
      sha256(token.binding),
      options.requiresPassword ?? false,
      options.signedInAt ?? null,
    ],
  );
  return token;
}

type CallerKind = 'refresh' | 'web';
type CallerSession = Parameters<
  PasswordChangeRepositoryPort['changePassword']
>[0]['session'];

function callerSession(account: Account, kind: CallerKind): CallerSession {
  return kind === 'refresh'
    ? { kind: 'refresh', id: account.callerFamilyId }
    : { kind: 'web', id: account.callerWebSessionId };
}

function liveLabel(session: CallerSession): string {
  return `${session.kind}:${session.id}`;
}

function changePassword(
  account: Account,
  options: {
    readonly session?: CallerSession;
    readonly client?: PostgresAuthClient;
    readonly expectedPasswordHash?: string;
  } = {},
): Promise<boolean> {
  return new PostgresPasswordChangeRepository(
    options.client ?? client,
    outbox,
  ).changePassword({
    userId: account.userId,
    expectedPasswordHash: options.expectedPasswordHash ?? STORED_PASSWORD_HASH,
    passwordHash: REPLACEMENT_PASSWORD_HASH,
    session: options.session ?? callerSession(account, 'refresh'),
    now: CHANGED_AT,
    emailDelivery: {
      kind: 'password_changed_notification',
      payload: { email: account.email },
      createdAt: CHANGED_AT,
    },
  });
}

/** A precondition, not the subject: a change that does not commit fails the test. */
async function changePasswordOrFail(account: Account): Promise<void> {
  if (!(await changePassword(account))) {
    throw new Error('the password change did not commit');
  }
}

type SignInKind = ConsumeVerificationTokenInput['signInSession']['kind'];

/** The session a Verification Sign-in commits together with its claim. */
function signInSession(
  kind: SignInKind,
): ConsumeVerificationTokenInput['signInSession'] {
  const expiresAt = new Date(VERIFY_AT.getTime() + 30 * DAY);
  if (kind === 'refresh') {
    return {
      kind,
      token: {
        id: `rft_${ulid()}`,
        familyId: `rfs_${ulid()}`,
        raw: randomSecret(),
        hash: sha256(randomSecret()),
        expiresAt,
      },
      issuedAt: VERIFY_AT,
    };
  }
  return {
    kind,
    sessionId: `wbs_${ulid()}`,
    token: { raw: randomSecret(), hash: sha256(randomSecret()), expiresAt },
    issuedAt: VERIFY_AT,
  };
}

/** The session id a Verification Sign-in would hand the caller. */
function sessionOf(
  session: ConsumeVerificationTokenInput['signInSession'],
): CallerSession {
  return session.kind === 'refresh'
    ? { kind: 'refresh', id: session.token.familyId }
    : { kind: 'web', id: session.sessionId };
}

/** Presents a token at the repository both verification flows share. */
function redeem(
  token: VerifiedToken,
  options: {
    readonly session?: ConsumeVerificationTokenInput['signInSession'];
    readonly binding?: string | undefined;
    readonly client?: PostgresAuthClient;
  } = {},
) {
  const binding = 'binding' in options ? options.binding : token.binding;
  return new PostgresVerificationTokenRepository(
    options.client ?? client,
    UNUSED_EMAIL_OUTBOX,
  ).consumeVerificationToken({
    tokenHash: sha256(token.raw),
    ...(binding === undefined ? {} : { browserBindingHash: sha256(binding) }),
    signInSession: options.session ?? signInSession('refresh'),
    now: VERIFY_AT,
  });
}

/** Sessions of the account still live, as `kind:id`. */
async function liveSessions(userId: string): Promise<readonly string[]> {
  const { rows } = await pool.query<{ session: string }>(
    `SELECT 'refresh:' || family_id AS session FROM refresh_tokens
     WHERE user_account_id = $1 AND revoked_at IS NULL
     UNION ALL
     SELECT 'web:' || id FROM web_sessions
     WHERE user_account_id = $1 AND revoked_at IS NULL
     ORDER BY 1`,
    [userId],
  );
  return rows.map((row) => row.session);
}

async function sessionCount(userId: string): Promise<number> {
  const { rows } = await pool.query<{ count: string }>(
    `SELECT ((SELECT count(*) FROM refresh_tokens WHERE user_account_id = $1)
           + (SELECT count(*) FROM web_sessions WHERE user_account_id = $1))
           AS count`,
    [userId],
  );
  return Number(rows[0]?.count);
}

async function storedPasswordHash(userId: string): Promise<string | undefined> {
  const { rows } = await pool.query<{ password_hash: string }>(
    `SELECT password_hash FROM auth_identities
     WHERE user_account_id = $1 AND provider = 'password'`,
    [userId],
  );
  return rows[0]?.password_hash;
}

function unused(): never {
  throw new Error('verification must not reach this collaborator');
}

const UNUSED_MFA: AuthMfaServicePort = {
  readRecoveryCodeStatus: async () => unused(),
  regenerateRecoveryCodes: async () => unused(),
  loginProof: async () => unused(),
  beginEnrollment: async () => unused(),
  confirmEnrollment: async () => unused(),
  removeFactor: async () => unused(),
};
const NO_SECURITY_EVENTS: AuthSecurityEventRecorderPort = {
  record: () => undefined,
};

/** The browser and BFF verification services over PostgreSQL. */
function verificationServices(
  accessTokens: UserAccessTokenIssuerPort = {
    issue: async () => ({ token: 'user-access-token', expiresIn: 900 }),
  },
  requireVerificationPassword = false,
) {
  const credentials = {
    userAccounts: new PostgresUserAccountRepository(
      client,
      UNUSED_EMAIL_OUTBOX,
    ),
    passwordHasher: {
      hash: async () => unused(),
      verify: async () => unused(),
      needsRehash: () => unused(),
    },
    rateLimiter: {
      check: async () => ({ allowed: true }),
      consume: async () => ({ allowed: true }),
    },
  };
  const tokens = opaqueTokenIssuer(
    OPAQUE_TOKEN_BINDINGS.verification.prefix,
    OPAQUE_TOKEN_BINDINGS.verification.ttlMs,
  );
  const clock = { now: () => VERIFY_AT };
  return {
    browser: new LocalRegistrationService(
      credentials,
      { count: async () => undefined },
      verificationTokens,
      tokens,
      UNUSED_EMAIL_OUTBOX,
      { accessTokens, refreshTokens: new CryptoRefreshToken() },
      clock,
      requireVerificationPassword,
      NO_SECURITY_EVENTS,
    ),
    bff: new WebSessionService(
      new PostgresWebSessionRepository(client),
      {
        sessionTokens: opaqueTokenIssuer(
          WEB_SESSION_POLICY.prefix,
          WEB_SESSION_POLICY.ttlMs,
        ),
        accessTokens,
        newSessionId: () => `wbs_${ulid()}`,
      },
      credentials,
      clock,
      { store: verificationTokens, tokens },
      UNUSED_MFA,
      NO_SECURITY_EVENTS,
    ),
  };
}

beforeAll(() => {
  pool = createTestPool();
  client = createPostgresAuthClient(testDatabaseUrl());
  verificationTokens = new PostgresVerificationTokenRepository(
    client,
    UNUSED_EMAIL_OUTBOX,
  );
  refreshSessions = new PostgresRefreshSessionRepository(client);
});

afterAll(async () => {
  await client.close();
  await pool.end();
});

beforeEach(async () => {
  outbox.failQueue = false;
  await resetIdentityTables(pool);
});

describe('password change cancels unused Verification Sign-in capabilities', () => {
  it('leaves an old bound token only the verification acknowledgement', async () => {
    const account = await seedAccount();
    const token = await seedVerifiedToken(account.userId);

    await expect(changePassword(account)).resolves.toBe(true);

    await expect(redeem(token)).resolves.toEqual({ kind: 'verified' });
    expect(await liveSessions(account.userId)).toEqual([
      `refresh:${account.callerFamilyId}`,
    ]);
  });

  const ORDERINGS = (['refresh', 'web'] as const).flatMap((caller) =>
    (['refresh', 'web-session'] as const).flatMap((claim) =>
      (['password change', 'verification'] as const).map(
        (first) => [caller, claim, first] as const,
      ),
    ),
  );

  it.each(ORDERINGS)(
    'caller %s session, %s claim: when %s takes the account lock first, no claimed session stays live',
    async (caller, claim, first) => {
      const account = await seedAccount();
      const token = await seedVerifiedToken(account.userId);
      const session = callerSession(account, caller);
      const change = (paused?: PostgresAuthClient) =>
        changePassword(account, {
          session,
          ...(paused === undefined ? {} : { client: paused }),
        });
      const claimSignIn = (paused?: PostgresAuthClient) =>
        redeem(token, {
          session: signInSession(claim),
          ...(paused === undefined ? {} : { client: paused }),
        });

      const results =
        first === 'password change'
          ? await racePausedFirst<unknown, unknown>(pool, client, change, () =>
              claimSignIn(),
            )
          : await racePausedFirst<unknown, unknown>(
              pool,
              client,
              claimSignIn,
              () => change(),
            );

      // Password change first: the claim finds its capability cancelled.
      // Verification first: the claim wins a session the change then revokes.
      const passwordChangeFirst = first === 'password change';
      expect(results).toEqual(
        passwordChangeFirst
          ? [true, { kind: 'verified' }]
          : [{ kind: 'signed_in', userId: account.userId }, true],
      );
      expect(await sessionCount(account.userId)).toBe(
        passwordChangeFirst ? 2 : 3,
      );
      expect(await liveSessions(account.userId)).toEqual([liveLabel(session)]);
    },
  );

  it.each(['refresh', 'web-session'] as const)(
    'keeps a caller %s session that came from Verification Sign-in',
    async (kind) => {
      const account = await seedAccount();
      const signedIn = signInSession(kind);
      await expect(
        redeem(await seedVerifiedToken(account.userId), { session: signedIn }),
      ).resolves.toEqual({ kind: 'signed_in', userId: account.userId });
      const otherToken = await seedVerifiedToken(account.userId);
      const session = sessionOf(signedIn);

      await expect(changePassword(account, { session })).resolves.toBe(true);

      expect(await liveSessions(account.userId)).toEqual([liveLabel(session)]);
      await expect(redeem(otherToken)).resolves.toEqual({ kind: 'verified' });
    },
  );

  it.each(['refresh', 'web'] as const)(
    'succeeds for a caller %s session that is already revoked, without reviving it',
    async (kind) => {
      const account = await seedAccount();
      const token = await seedVerifiedToken(account.userId);
      const session = callerSession(account, kind);
      await pool.query(
        kind === 'refresh'
          ? 'UPDATE refresh_tokens SET revoked_at = $2 WHERE family_id = $1'
          : 'UPDATE web_sessions SET revoked_at = $2 WHERE id = $1',
        [session.id, NOW],
      );

      await expect(changePassword(account, { session })).resolves.toBe(true);

      expect(await liveSessions(account.userId)).toEqual([]);
      await expect(redeem(token)).resolves.toEqual({ kind: 'verified' });
    },
  );

  // The notice is the transaction's last step, so failing it rolls back the
  // cancellation before it. That no notice row survives the rollback is
  // asserted against the real outbox in local-auth-email-outbox.spec.ts.
  it('keeps the capability, password and sessions when the change rolls back', async () => {
    const account = await seedAccount();
    const token = await seedVerifiedToken(account.userId);
    outbox.failQueue = true;

    await expect(changePassword(account)).rejects.toThrow(
      'outbox is unavailable',
    );

    expect(await storedPasswordHash(account.userId)).toBe(STORED_PASSWORD_HASH);
    expect(await liveSessions(account.userId)).toHaveLength(2);
    await expect(redeem(token)).resolves.toEqual({
      kind: 'signed_in',
      userId: account.userId,
    });
  });

  it('changes nothing when the current password no longer matches', async () => {
    const account = await seedAccount();
    const token = await seedVerifiedToken(account.userId);

    await expect(
      changePassword(account, {
        expectedPasswordHash: `${STORED_PASSWORD_HASH}-stale`,
      }),
    ).resolves.toBe(false);

    expect(await storedPasswordHash(account.userId)).toBe(STORED_PASSWORD_HASH);
    expect(await liveSessions(account.userId)).toHaveLength(2);
    await expect(redeem(token)).resolves.toEqual({
      kind: 'signed_in',
      userId: account.userId,
    });
  });

  const CONTROLS = [
    ['a missing binding', { binding: undefined }, { kind: 'verified' }],
    ['a mismatched binding', { binding: 'other' }, { kind: 'verified' }],
    ['an expired token', { expiresAt: NOW }, { kind: 'invalid' }],
    ['an already claimed token', { signedInAt: NOW }, { kind: 'verified' }],
    ['an enabled MFA factor', { mfa: true }, { kind: 'verified' }],
  ] as const;

  // Each case runs once without and once after a password change, which must
  // leave its existing outcome alone.
  it.each(
    CONTROLS.flatMap(([name, setup, expected]) =>
      (['without', 'after'] as const).map(
        (change) => [name, change, setup, expected] as const,
      ),
    ),
  )(
    'answers %s the same %s a password change',
    async (_case, change, setup, expected) => {
      const account = await seedAccount();
      if ('mfa' in setup) await seedEnabledMfaFactor(account.userId);
      const token = await seedVerifiedToken(account.userId, {
        ...('expiresAt' in setup ? { expiresAt: setup.expiresAt } : {}),
        ...('signedInAt' in setup ? { signedInAt: setup.signedInAt } : {}),
      });
      if (change === 'after') await changePasswordOrFail(account);

      await expect(
        redeem(token, 'binding' in setup ? { binding: setup.binding } : {}),
      ).resolves.toEqual(expected);
    },
  );
});

describe('browser and BFF verification after a password change', () => {
  it('still signs the bound browser in when no password change happened', async () => {
    const { browser, bff } = verificationServices();
    const browserAccount = await seedAccount();
    const browserToken = await seedVerifiedToken(browserAccount.userId);
    const bffAccount = await seedAccount();
    const bffToken = await seedVerifiedToken(bffAccount.userId);

    await expect(
      browser.verify(browserToken.raw, IP, browserToken.binding),
    ).resolves.toMatchObject({ accessToken: 'user-access-token' });
    const created = await bff.createWebSessionFromVerification({
      token: bffToken.raw,
      browserBinding: bffToken.binding,
    });
    expect(typeof created?.token).toBe('string');
    expect(await liveSessions(bffAccount.userId)).toHaveLength(3);
  });

  // Enforcement decides whether a token is issued requiring the registration
  // password (ADR-0123), so both the service flag and the token it would have
  // issued vary together. An active account's verified token needs no proof.
  it.each([false, true])(
    'acknowledges an old bound token without session credentials (registration-password enforcement: %s)',
    async (requiresPassword) => {
      const { browser, bff } = verificationServices(
        undefined,
        requiresPassword,
      );
      const account = await seedAccount();
      const token = await seedVerifiedToken(account.userId, {
        requiresPassword,
      });
      await expect(changePassword(account)).resolves.toBe(true);

      await expect(
        browser.verify(token.raw, IP, token.binding),
      ).resolves.toBeUndefined();
      await expect(
        bff.createWebSessionFromVerification({
          token: token.raw,
          browserBinding: token.binding,
        }),
      ).resolves.toBeUndefined();
      expect(await liveSessions(account.userId)).toEqual([
        `refresh:${account.callerFamilyId}`,
      ]);
    },
  );

  it('lets a browser claim committed first return a late JWT whose Refresh Session cannot renew', async () => {
    const issuedAtSeconds = Math.floor(VERIFY_AT.getTime() / 1000) + 3_600;
    const keys = await generateKeyPair('RS256', { extractable: true });
    const signer = new JoseUserAccessTokenService(
      {
        privateKeyPem: await exportPKCS8(keys.privateKey),
        keyId: 'user-access-test',
        issuer: 'https://api.test.aihub.example.com',
        audience: 'aihub-user-api',
        expiresInSeconds: 900,
        clockSkewSeconds: 60,
      },
      () => issuedAtSeconds,
    );
    let reachIssuance = () => {};
    const issuanceReached = new Promise<void>((resolve) => {
      reachIssuance = resolve;
    });
    let releaseIssuance = () => {};
    const issuanceReleased = new Promise<void>((resolve) => {
      releaseIssuance = resolve;
    });
    const { browser } = verificationServices({
      issue: async (...args) => {
        reachIssuance();
        await issuanceReleased;
        return signer.issue(...args);
      },
    });
    const account = await seedAccount();
    const token = await seedVerifiedToken(account.userId);

    const verifying = browser.verify(token.raw, IP, token.binding);
    await issuanceReached;
    await expect(changePassword(account)).resolves.toBe(true);
    releaseIssuance();
    const issued = await verifying;

    expect(issued).toMatchObject({ expiresIn: 900 });
    if (issued === undefined) throw new Error('verification signed nobody in');
    const claims = decodeJwt(issued.accessToken);
    expect(claims.iat).toBe(issuedAtSeconds);
    expect(claims.exp).toBe(issuedAtSeconds + 900);

    const refreshToken = await refreshSessions.findRefreshTokenByHash(
      sha256(issued.refreshToken),
    );
    if (refreshToken === undefined) throw new Error('no Refresh Session');
    await expect(
      refreshSessions.rotateRefreshToken({
        tokenId: refreshToken.tokenId,
        tokenHash: sha256(issued.refreshToken),
        successor: new CryptoRefreshToken().issue(VERIFY_AT),
        now: VERIFY_AT,
      }),
    ).resolves.toEqual({ kind: 'invalid', reason: 'revoked' });
    expect(await liveSessions(account.userId)).toEqual([
      `refresh:${account.callerFamilyId}`,
    ]);
  });

  it('does not restore a BFF Web Session that a later password change revoked', async () => {
    const { bff } = verificationServices();
    const account = await seedAccount();
    const token = await seedVerifiedToken(account.userId);
    const created = await bff.createWebSessionFromVerification({
      token: token.raw,
      browserBinding: token.binding,
    });
    if (created === undefined) throw new Error('verification signed nobody in');

    await expect(changePassword(account)).resolves.toBe(true);

    await expect(
      bff.exchangeWebSession({ token: created.token }, IP),
    ).rejects.toMatchObject({ code: 'AUTH_WEB_SESSION_INVALID' });
  });
});
