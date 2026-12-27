import { createHash, randomBytes } from 'node:crypto';

import type { Pool } from 'pg';
import { ulid } from 'ulid';

import { PostgresUserAccountRepository } from '@/modules/auth/accounts/infrastructure/postgres-user-account.repository';
import { ARGON2ID_DUMMY_HASH } from '@/modules/auth/local-credentials/application/argon2id-parameters';
import { Argon2PasswordHasher } from '@/modules/auth/local-credentials/infrastructure/argon2-password.hasher';
import { PostgresPasswordResetTokenRepository } from '@/modules/auth/password-reset/infrastructure/postgres-password-reset-token.repository';
import { UNUSED_EMAIL_OUTBOX } from '@/modules/auth/testing/stubs/email-outbox.stub';
import { PostgresVerificationTokenRepository } from '@/modules/auth/verification/infrastructure/postgres-verification-token.repository';
import type { IssuedRefreshToken } from '@/modules/auth/web-sessions/application/refresh/refresh-token.port';
import {
  createPostgresAuthClient,
  withAuthDatabaseClock,
} from '../postgres-auth.client';

import {
  createTestPool,
  resetIdentityTables,
  testDatabaseUrl,
  waitForBlockedBy,
} from '../../shared/database';

const DAY = 24 * 60 * 60 * 1000;
const NOW = new Date();
const EXPIRES_AT = new Date(NOW.getTime() + DAY);
const EMAIL = 'verify@example.com';

let pool: Pool;
let client: ReturnType<typeof createPostgresAuthClient>;
let accounts: PostgresUserAccountRepository;
let verificationTokens: PostgresVerificationTokenRepository;
let resets: PostgresPasswordResetTokenRepository;

function tokenHash(): string {
  return createHash('sha256')
    .update(randomBytes(32).toString('base64url'), 'utf8')
    .digest('hex');
}

async function seedAccount(
  status:
    | 'pending_verification'
    | 'active'
    | 'disabled' = 'pending_verification',
  email = EMAIL,
): Promise<string> {
  const id = `usr_${ulid()}`;
  await pool.query(
    `INSERT INTO user_accounts (id, username, status, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $4)`,
    [id, `user-${id.slice(4, 16).toLowerCase()}`, status, NOW],
  );
  await pool.query(
    `INSERT INTO auth_identities (
       id, user_account_id, provider, canonical_email, password_hash,
       created_at, updated_at
     ) VALUES ($1, $2, 'password', $3, $4, $5, $5)`,
    [`auth_${ulid()}`, id, email, ARGON2ID_DUMMY_HASH, NOW],
  );
  return id;
}

async function insertToken(options: {
  readonly userId: string;
  readonly hash: string;
  readonly expiresAt?: Date;
  readonly createdAt?: Date;
  readonly bindingHash?: string;
}): Promise<string> {
  const id = `evt_${ulid()}`;
  await pool.query(
    `INSERT INTO email_verification_tokens (
       id, user_account_id, token_hash, expires_at, consumed_at, created_at,
       browser_binding_hash
     ) VALUES ($1, $2, $3, $4, NULL, $5, $6)`,
    [
      id,
      options.userId,
      options.hash,
      options.expiresAt ?? EXPIRES_AT,
      options.createdAt ?? NOW,
      options.bindingHash ?? null,
    ],
  );
  return id;
}

async function verify(hash: string, now = NOW): Promise<boolean> {
  const repository = new PostgresVerificationTokenRepository(
    withAuthDatabaseClock(client, () => now),
    UNUSED_EMAIL_OUTBOX,
  );
  const outcome = await repository.consumeVerificationToken({
    tokenHash: hash,
    signInSession: signInSession(tokenHash()),
    now,
  });
  return outcome.kind !== 'invalid';
}

/** The pre-issued session a Verification Sign-in commits with its claim. */
function signInSession(tokenHash: string) {
  const token: IssuedRefreshToken = {
    id: `rft_${ulid()}`,
    familyId: `rfs_${ulid()}`,
    raw: 'raw-refresh-token',
    hash: tokenHash,
    expiresAt: EXPIRES_AT,
  };
  return { kind: 'refresh', token, issuedAt: NOW } as const;
}

async function beginLockHolderTransaction() {
  const connection = await pool.connect();
  try {
    await connection.query('BEGIN');
    const { rows } = await connection.query<{ pid: number }>(
      'SELECT pg_backend_pid() AS pid',
    );
    const pid = rows[0]?.pid;
    if (pid === undefined)
      throw new Error('lock holder reported no backend pid');
    return { connection, pid };
  } catch (error) {
    connection.release(true);
    throw error;
  }
}

beforeAll(() => {
  pool = createTestPool();
  client = createPostgresAuthClient(testDatabaseUrl());
  accounts = new PostgresUserAccountRepository(client, UNUSED_EMAIL_OUTBOX);
  verificationTokens = new PostgresVerificationTokenRepository(
    client,
    UNUSED_EMAIL_OUTBOX,
  );
  resets = new PostgresPasswordResetTokenRepository(
    client,
    UNUSED_EMAIL_OUTBOX,
  );
});

afterAll(async () => {
  await client.close();
  await pool.end();
});

beforeEach(async () => {
  await resetIdentityTables(pool);
});

describe('local email verification against PostgreSQL', () => {
  it('replays only the unexpired token that activated the active account', async () => {
    const userId = await seedAccount();
    const hash = tokenHash();
    await insertToken({ userId, hash });

    await expect(verify(hash)).resolves.toBe(true);
    await expect(verify(hash)).resolves.toBe(true);
    await expect(verify(hash, EXPIRES_AT)).resolves.toBe(false);

    const account = await pool.query<{ status: string }>(
      'SELECT status FROM user_accounts WHERE id = $1',
      [userId],
    );
    const token = await pool.query<{
      consumed_reason: string | null;
      consumed_at: Date | null;
    }>(
      `SELECT consumed_at, consumed_reason
       FROM email_verification_tokens WHERE token_hash = $1`,
      [hash],
    );
    expect(account.rows[0]?.status).toBe('active');
    expect(token.rows[0]?.consumed_at).toBeInstanceOf(Date);
    expect(token.rows[0]?.consumed_reason).toBe('verified');
  });

  it('keeps a resent token invalid even after its replacement activates the account', async () => {
    const userId = await seedAccount();
    const oldHash = tokenHash();
    await insertToken({ userId, hash: oldHash });

    const replacementHash = tokenHash();
    await expect(
      verificationTokens.rotateVerificationToken({
        email: EMAIL,
        tokenId: `evt_${ulid()}`,
        tokenHash: replacementHash,
        tokenExpiresAt: EXPIRES_AT,
        requiresPassword: false,
        now: NOW,
      }),
    ).resolves.toEqual({ email: EMAIL });

    await expect(verify(oldHash)).resolves.toBe(false);
    await expect(verify(replacementHash)).resolves.toBe(true);
    await expect(verify(oldHash)).resolves.toBe(false);

    const reasons = await pool.query<{
      token_hash: string;
      consumed_reason: string | null;
    }>(
      `SELECT token_hash, consumed_reason
       FROM email_verification_tokens WHERE token_hash = ANY($1::text[])`,
      [[oldHash, replacementHash]],
    );
    expect(reasons.rows).toEqual(
      expect.arrayContaining([
        { token_hash: oldHash, consumed_reason: 'superseded' },
        { token_hash: replacementHash, consumed_reason: 'verified' },
      ]),
    );
  });

  it('rejects unknown, expired, and disabled-account tokens', async () => {
    const pendingUserId = await seedAccount(
      'pending_verification',
      'pending@example.com',
    );
    const expiredHash = tokenHash();
    await insertToken({
      userId: pendingUserId,
      hash: expiredHash,
      expiresAt: NOW,
    });

    const disabledUserId = await seedAccount(
      'disabled',
      'disabled@example.com',
    );
    const disabledHash = tokenHash();
    await insertToken({ userId: disabledUserId, hash: disabledHash });

    await expect(verify(tokenHash())).resolves.toBe(false);
    await expect(verify(expiredHash)).resolves.toBe(false);
    await expect(verify(disabledHash)).resolves.toBe(false);

    const pendingAccount = await pool.query<{ status: string }>(
      'SELECT status FROM user_accounts WHERE id = $1',
      [pendingUserId],
    );
    const disabledAccount = await pool.query<{ status: string }>(
      'SELECT status FROM user_accounts WHERE id = $1',
      [disabledUserId],
    );
    expect(pendingAccount.rows[0]?.status).toBe('pending_verification');
    expect(disabledAccount.rows[0]?.status).toBe('disabled');
  });

  it('rejects a verification token at expiry after the account lock wait', async () => {
    const userId = await seedAccount();
    const expiresAt = new Date(NOW.getTime() + 1_000);
    const hash = tokenHash();
    const binding = tokenHash();
    await insertToken({ userId, hash, expiresAt, bindingHash: binding });

    let databaseNow = new Date(NOW);
    const delayedRepository = new PostgresVerificationTokenRepository(
      withAuthDatabaseClock(client, () => databaseNow),
      UNUSED_EMAIL_OUTBOX,
    );
    const holder = await pool.connect();
    let verification: Promise<unknown> | undefined;
    try {
      await holder.query('BEGIN');
      await holder.query(
        'SELECT id FROM user_accounts WHERE id = $1 FOR UPDATE',
        [userId],
      );
      const { rows } = await holder.query<{ pid: number }>(
        'SELECT pg_backend_pid() AS pid',
      );
      const holderPid = rows[0]?.pid;
      if (holderPid === undefined) throw new Error('lock holder pid missing');

      verification = delayedRepository.consumeVerificationToken({
        tokenHash: hash,
        browserBindingHash: binding,
        signInSession: signInSession(tokenHash()),
        now: NOW,
      });
      await waitForBlockedBy(pool, holderPid);
      databaseNow = expiresAt;
      await holder.query('COMMIT');

      await expect(verification).resolves.toEqual({ kind: 'invalid' });
      const durable = await pool.query<{
        status: string;
        consumed_at: Date | null;
        signed_in_at: Date | null;
      }>(
        `SELECT account.status, token.consumed_at, token.signed_in_at
         FROM user_accounts account
         JOIN email_verification_tokens token
           ON token.user_account_id = account.id
         WHERE token.token_hash = $1`,
        [hash],
      );
      expect(durable.rows[0]).toEqual({
        status: 'pending_verification',
        consumed_at: null,
        signed_in_at: null,
      });
      await expect(
        pool.query('SELECT 1 FROM refresh_tokens WHERE user_account_id = $1', [
          userId,
        ]),
      ).resolves.toMatchObject({ rows: [] });
    } finally {
      await holder.query('ROLLBACK').catch(() => undefined);
      holder.release();
      if (verification !== undefined) await verification.catch(() => undefined);
    }
  });

  it('requires a reason for every consumed token', async () => {
    const userId = await seedAccount();
    const hash = tokenHash();
    await insertToken({ userId, hash });

    await expect(
      pool.query(
        `UPDATE email_verification_tokens
         SET consumed_at = $2, consumed_reason = NULL
         WHERE token_hash = $1`,
        [hash, NOW],
      ),
    ).rejects.toMatchObject({ code: '23514' });
  });

  it('acknowledges both concurrent submissions of the same valid token', async () => {
    const userId = await seedAccount();
    const hash = tokenHash();
    await insertToken({ userId, hash });

    const { connection: holder, pid: holderPid } =
      await beginLockHolderTransaction();
    let firstVerification: Promise<boolean> | undefined;
    let secondVerification: Promise<boolean> | undefined;
    try {
      await holder.query(
        'SELECT id FROM user_accounts WHERE id = $1 FOR UPDATE',
        [userId],
      );

      firstVerification = verify(hash);
      const firstVerificationPid = await waitForBlockedBy(pool, holderPid);
      secondVerification = verify(hash);
      await waitForBlockedBy(pool, firstVerificationPid);

      await holder.query('COMMIT');
      await expect(
        Promise.all([firstVerification, secondVerification]),
      ).resolves.toEqual([true, true]);
    } finally {
      holder.release(true);
      if (firstVerification !== undefined) {
        await firstVerification.catch(() => undefined);
      }
      if (secondVerification !== undefined) {
        await secondVerification.catch(() => undefined);
      }
    }

    const account = await pool.query<{ status: string }>(
      'SELECT status FROM user_accounts WHERE id = $1',
      [userId],
    );
    expect(account.rows[0]?.status).toBe('active');
  });

  it('serializes verification before resend without sending a replacement', async () => {
    const userId = await seedAccount();
    const hash = tokenHash();
    await insertToken({ userId, hash });

    const { connection: holder, pid: holderPid } =
      await beginLockHolderTransaction();
    let verification: Promise<boolean> | undefined;
    let resend: Promise<{ readonly email: string } | undefined> | undefined;
    try {
      await holder.query(
        'SELECT id FROM email_verification_tokens WHERE token_hash = $1 FOR UPDATE',
        [hash],
      );

      verification = verify(hash);
      const verificationPid = await waitForBlockedBy(pool, holderPid);
      resend = verificationTokens.rotateVerificationToken({
        email: EMAIL,
        tokenId: `evt_${ulid()}`,
        tokenHash: tokenHash(),
        tokenExpiresAt: EXPIRES_AT,
        requiresPassword: false,
        now: NOW,
      });
      await waitForBlockedBy(pool, verificationPid);

      await holder.query('COMMIT');
      await expect(verification).resolves.toBe(true);
      await expect(resend).resolves.toBeUndefined();

      const tokens = await pool.query<{ token_hash: string }>(
        'SELECT token_hash FROM email_verification_tokens WHERE user_account_id = $1',
        [userId],
      );
      expect(tokens.rows).toEqual([{ token_hash: hash }]);
    } finally {
      holder.release(true);
      if (verification !== undefined) await verification.catch(() => undefined);
      if (resend !== undefined) await resend.catch(() => undefined);
    }
  });

  it('serializes resend before verification and rejects the superseded token', async () => {
    const userId = await seedAccount();
    const oldHash = tokenHash();
    await insertToken({ userId, hash: oldHash });

    const { connection: holder, pid: holderPid } =
      await beginLockHolderTransaction();
    let resend: Promise<{ readonly email: string } | undefined> | undefined;
    let verification: Promise<boolean> | undefined;
    const replacementHash = tokenHash();
    try {
      await holder.query(
        'SELECT id FROM email_verification_tokens WHERE token_hash = $1 FOR UPDATE',
        [oldHash],
      );

      resend = verificationTokens.rotateVerificationToken({
        email: EMAIL,
        tokenId: `evt_${ulid()}`,
        tokenHash: replacementHash,
        tokenExpiresAt: EXPIRES_AT,
        requiresPassword: false,
        now: NOW,
      });
      const resendPid = await waitForBlockedBy(pool, holderPid);
      verification = verify(oldHash);
      await waitForBlockedBy(pool, resendPid);

      await holder.query('COMMIT');
      await expect(resend).resolves.toEqual({ email: EMAIL });
      await expect(verification).resolves.toBe(false);

      const tokens = await pool.query<{
        token_hash: string;
        consumed_reason: string | null;
      }>(
        `SELECT token_hash, consumed_reason
         FROM email_verification_tokens WHERE user_account_id = $1`,
        [userId],
      );
      expect(tokens.rows).toEqual(
        expect.arrayContaining([
          { token_hash: oldHash, consumed_reason: 'superseded' },
          { token_hash: replacementHash, consumed_reason: null },
        ]),
      );
    } finally {
      holder.release(true);
      if (resend !== undefined) await resend.catch(() => undefined);
      if (verification !== undefined) await verification.catch(() => undefined);
    }
  });

  describe('Verification Sign-in', () => {
    it('stores the binding hash on register and resend tokens', async () => {
      const registerBinding = tokenHash();
      await accounts.register({
        email: 'bound@example.com',
        username: 'bound_01',
        passwordHash: ARGON2ID_DUMMY_HASH,
        tokenId: `evt_${ulid()}`,
        tokenHash: tokenHash(),
        tokenExpiresAt: EXPIRES_AT,
        requiresPassword: false,
        browserBindingHash: registerBinding,
        now: NOW,
      });
      const resendBinding = tokenHash();
      await verificationTokens.rotateVerificationToken({
        email: 'bound@example.com',
        tokenId: `evt_${ulid()}`,
        tokenHash: tokenHash(),
        tokenExpiresAt: EXPIRES_AT,
        requiresPassword: false,
        browserBindingHash: resendBinding,
        now: new Date(NOW.getTime() + 1_000),
      });

      const { rows } = await pool.query<{
        browser_binding_hash: string;
        consumed_reason: string | null;
      }>(
        `SELECT browser_binding_hash, consumed_reason
         FROM email_verification_tokens ORDER BY created_at`,
      );
      expect(rows).toEqual([
        {
          browser_binding_hash: registerBinding,
          consumed_reason: 'superseded',
        },
        { browser_binding_hash: resendBinding, consumed_reason: null },
      ]);
    });

    it('leaves no session behind when the request only verifies', async () => {
      const userId = await seedAccount();
      const hash = tokenHash();
      await insertToken({ userId, hash, bindingHash: tokenHash() });

      // Another browser presents the link, so it verifies without a binding
      // that could claim the sign-in.
      await expect(
        verificationTokens.consumeVerificationToken({
          tokenHash: hash,
          browserBindingHash: tokenHash(),
          signInSession: signInSession(tokenHash()),
          now: NOW,
        }),
      ).resolves.toEqual({ kind: 'verified' });
      expect(
        await pool.query(
          'SELECT 1 FROM refresh_tokens WHERE user_account_id = $1',
          [userId],
        ),
      ).toMatchObject({ rows: [] });
    });

    it('signs in once, only with the matching binding, even after an earlier verification', async () => {
      const userId = await seedAccount();
      const hash = tokenHash();
      const binding = tokenHash();
      await insertToken({ userId, hash, bindingHash: binding });

      await expect(
        verificationTokens.consumeVerificationToken({
          tokenHash: hash,
          signInSession: signInSession(tokenHash()),
          now: NOW,
        }),
      ).resolves.toEqual({ kind: 'verified' });
      await expect(
        verificationTokens.consumeVerificationToken({
          tokenHash: hash,
          browserBindingHash: tokenHash(),
          signInSession: signInSession(tokenHash()),
          now: NOW,
        }),
      ).resolves.toEqual({ kind: 'verified' });
      await expect(
        verificationTokens.consumeVerificationToken({
          tokenHash: hash,
          browserBindingHash: binding,
          signInSession: signInSession(tokenHash()),
          now: NOW,
        }),
      ).resolves.toEqual({ kind: 'signed_in', userId });
      await expect(
        verificationTokens.consumeVerificationToken({
          tokenHash: hash,
          browserBindingHash: binding,
          signInSession: signInSession(tokenHash()),
          now: NOW,
        }),
      ).resolves.toEqual({ kind: 'verified' });

      const sessions = await pool.query<{ token_hash: string }>(
        'SELECT token_hash FROM refresh_tokens WHERE user_account_id = $1',
        [userId],
      );
      expect(sessions.rows).toHaveLength(1);
    });

    it('keeps the one-time sign-in available when the Refresh Session write fails, then signs in on retry', async () => {
      const userId = await seedAccount();
      const hash = tokenHash();
      const binding = tokenHash();
      await insertToken({ userId, hash, bindingHash: binding });

      // A stored session with the sign-in's token hash makes the insert fail.
      const blocked = tokenHash();
      await pool.query(
        `INSERT INTO refresh_tokens (
           id, family_id, user_account_id, token_hash, issued_at, expires_at
         ) VALUES ($1, $2, $3, $4, $5, $6)`,
        [`rft_${ulid()}`, `rfs_${ulid()}`, userId, blocked, NOW, EXPIRES_AT],
      );

      await expect(
        verificationTokens.consumeVerificationToken({
          tokenHash: hash,
          browserBindingHash: binding,
          signInSession: signInSession(blocked),
          now: NOW,
        }),
      ).rejects.toMatchObject({ code: '23505' });

      // The claim shares one transaction with the verification it follows, so
      // the failed insert rolls all of it back (ADR-0055). The same link
      // therefore verifies and signs in on the retry, and is not half-applied.
      const rolledBack = await pool.query<{
        signed_in_at: Date | null;
        consumed_at: Date | null;
        consumed_reason: string | null;
        status: string;
      }>(
        `SELECT token.signed_in_at, token.consumed_at, token.consumed_reason,
                account.status
         FROM email_verification_tokens token
         JOIN user_accounts account ON account.id = token.user_account_id
         WHERE token.token_hash = $1`,
        [hash],
      );
      expect(rolledBack.rows[0]).toEqual({
        signed_in_at: null,
        consumed_at: null,
        consumed_reason: null,
        status: 'pending_verification',
      });

      await expect(
        verificationTokens.consumeVerificationToken({
          tokenHash: hash,
          browserBindingHash: binding,
          signInSession: signInSession(tokenHash()),
          now: NOW,
        }),
      ).resolves.toEqual({ kind: 'signed_in', userId });

      const sessions = await pool.query<{ token_hash: string }>(
        'SELECT token_hash FROM refresh_tokens WHERE user_account_id = $1 ORDER BY issued_at',
        [userId],
      );
      expect(sessions.rows).toHaveLength(2);
    });

    it('lets exactly one of two concurrent matching requests sign in', async () => {
      const userId = await seedAccount();
      const hash = tokenHash();
      const binding = tokenHash();
      await insertToken({ userId, hash, bindingHash: binding });

      const outcomes = await Promise.all([
        verificationTokens.consumeVerificationToken({
          tokenHash: hash,
          browserBindingHash: binding,
          signInSession: signInSession(tokenHash()),
          now: NOW,
        }),
        verificationTokens.consumeVerificationToken({
          tokenHash: hash,
          browserBindingHash: binding,
          signInSession: signInSession(tokenHash()),
          now: NOW,
        }),
      ]);

      expect(outcomes.map((outcome) => outcome.kind).sort()).toEqual([
        'signed_in',
        'verified',
      ]);
    });

    it('never signs in with a superseded, expired, unbound, or disabled-account token', async () => {
      const binding = tokenHash();

      const superseded = await seedAccount(
        'pending_verification',
        'a@example.com',
      );
      const oldHash = tokenHash();
      await insertToken({
        userId: superseded,
        hash: oldHash,
        bindingHash: binding,
      });
      await verificationTokens.rotateVerificationToken({
        email: 'a@example.com',
        tokenId: `evt_${ulid()}`,
        tokenHash: tokenHash(),
        tokenExpiresAt: EXPIRES_AT,
        requiresPassword: false,
        now: new Date(NOW.getTime() + 1_000),
      });
      await expect(
        verificationTokens.consumeVerificationToken({
          tokenHash: oldHash,
          browserBindingHash: binding,
          signInSession: signInSession(tokenHash()),
          now: NOW,
        }),
      ).resolves.toEqual({ kind: 'invalid' });

      const expired = await seedAccount(
        'pending_verification',
        'b@example.com',
      );
      const expiredHash = tokenHash();
      await insertToken({
        userId: expired,
        hash: expiredHash,
        bindingHash: binding,
      });
      const expiredVerificationTokens = new PostgresVerificationTokenRepository(
        withAuthDatabaseClock(client, () => EXPIRES_AT),
        UNUSED_EMAIL_OUTBOX,
      );
      await expect(
        expiredVerificationTokens.consumeVerificationToken({
          tokenHash: expiredHash,
          browserBindingHash: binding,
          signInSession: signInSession(tokenHash()),
          now: EXPIRES_AT,
        }),
      ).resolves.toEqual({ kind: 'invalid' });

      const unbound = await seedAccount(
        'pending_verification',
        'c@example.com',
      );
      const unboundHash = tokenHash();
      await insertToken({ userId: unbound, hash: unboundHash });
      await expect(
        verificationTokens.consumeVerificationToken({
          tokenHash: unboundHash,
          browserBindingHash: binding,
          signInSession: signInSession(tokenHash()),
          now: NOW,
        }),
      ).resolves.toEqual({ kind: 'verified' });

      const disabled = await seedAccount('disabled', 'd@example.com');
      const disabledHash = tokenHash();
      await insertToken({
        userId: disabled,
        hash: disabledHash,
        bindingHash: binding,
      });
      await expect(
        verificationTokens.consumeVerificationToken({
          tokenHash: disabledHash,
          browserBindingHash: binding,
          signInSession: signInSession(tokenHash()),
          now: NOW,
        }),
      ).resolves.toEqual({ kind: 'invalid' });
    });
  });
});

describe('password hashes from the installed argon2 against PostgreSQL', () => {
  // The hash constraint once pinned one parameter order and an argon2 upgrade
  // emitted another, so these use the real hasher rather than a fixed string.
  const hasher = new Argon2PasswordHasher();

  it('registers an account with a real password hash', async () => {
    const passwordHash = await hasher.hash('correct horse battery staple');

    await accounts.register({
      email: 'real-hash@example.com',
      username: 'real_hash_01',
      passwordHash,
      tokenId: `evt_${ulid()}`,
      tokenHash: tokenHash(),
      tokenExpiresAt: EXPIRES_AT,
      requiresPassword: false,
      browserBindingHash: tokenHash(),
      now: NOW,
    });

    const { rows } = await pool.query<{ password_hash: string }>(
      `SELECT password_hash FROM auth_identities WHERE canonical_email = $1`,
      ['real-hash@example.com'],
    );
    expect(rows).toHaveLength(1);
    await expect(
      hasher.verify(
        'correct horse battery staple',
        rows[0]?.password_hash ?? '',
      ),
    ).resolves.toBe(true);
  });

  it('resets a password to a real password hash', async () => {
    const userId = await seedAccount('active', 'reset-real@example.com');
    const rawToken = randomBytes(32).toString('base64url');
    const resetTokenHash = createHash('sha256')
      .update(rawToken, 'utf8')
      .digest('hex');
    await resets.issuePasswordResetToken({
      email: 'reset-real@example.com',
      tokenId: `prt_${ulid()}`,
      tokenHash: resetTokenHash,
      tokenExpiresAt: EXPIRES_AT,
      now: NOW,
    });

    const result = await resets.consumePasswordReset({
      tokenHash: resetTokenHash,
      passwordHash: await hasher.hash('a new passphrase'),
      now: new Date(NOW.getTime() + 1_000),
    });

    expect(result).toEqual({
      kind: 'reset',
      userId,
    });
  });
});
