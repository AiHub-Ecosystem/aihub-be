import { createHash, randomBytes } from 'node:crypto';

import type { Pool } from 'pg';
import { ulid } from 'ulid';

import { createCliRuntimeSecretProvider } from '@/cli/clients/runtime/runtime-secret-provider';
import type { InsertEmailDeliveryRequestInput } from '@/modules/auth/email-delivery/application/ports/email-delivery-request.port';
import type { QueueEmailDeliveryRequestInput } from '@/modules/auth/email-delivery/application/ports/email-outbox.port';
import { PostgresEmailDeliveryRequestRepository } from '@/modules/auth/email-delivery/infrastructure/postgres/postgres-email-delivery-request.repository';
import { ARGON2ID_DUMMY_HASH } from '@/modules/auth/local-credentials/application/argon2id-parameters';
import type { MfaSessionProof } from '@/modules/auth/mfa/application/auth-mfa-repository.port';
import { PostgresAuthMfaRepository } from '@/modules/auth/mfa/infrastructure/postgres-auth-mfa.repository';
import { PostgresRefreshSessionRepository } from '@/modules/auth/web-sessions/infrastructure/postgres-refresh-session.repository';
import { PostgresWebSessionRepository } from '@/modules/auth/web-sessions/infrastructure/postgres-web-session.repository';
import { createDatabaseTestEmailOutbox } from '../../shared/email-outbox';
import {
  type PostgresAuthClient,
  createPostgresAuthClient,
  withAuthDatabaseClock,
} from '../postgres-auth.client';

import {
  createTestPool,
  resetIdentityTables,
  testDatabaseUrl,
  waitForBlockedBy,
} from '../../shared/database';

const NOW = new Date();
const EMAIL = 'mfa@example.com';
const PASSWORD_HASH = ARGON2ID_DUMMY_HASH;

class FailingEmailRequests extends PostgresEmailDeliveryRequestRepository {
  override async insert(
    _transaction: Parameters<
      PostgresEmailDeliveryRequestRepository['insert']
    >[0],
    _input: InsertEmailDeliveryRequestInput,
  ): Promise<void> {
    throw new Error('email delivery request store is unavailable');
  }
}

let pool: Pool;
let client: PostgresAuthClient;
let refreshSessions: PostgresRefreshSessionRepository;
let webSessions: PostgresWebSessionRepository;
let mfa: PostgresAuthMfaRepository;

beforeAll(() => {
  pool = createTestPool();
  client = createPostgresAuthClient(testDatabaseUrl());
  refreshSessions = new PostgresRefreshSessionRepository(client);
  webSessions = new PostgresWebSessionRepository(client);
  const secrets = createCliRuntimeSecretProvider().getSnapshot().emailOutbox;
  mfa = new PostgresAuthMfaRepository(
    client,
    createDatabaseTestEmailOutbox(secrets),
  );
});

afterAll(async () => {
  await client.close();
  await pool.end();
});

beforeEach(async () => {
  await resetIdentityTables(pool);
});

function tokenHash(): string {
  return createHash('sha256')
    .update(randomBytes(32).toString('base64url'), 'utf8')
    .digest('hex');
}

async function seedAccount(): Promise<string> {
  const userId = `usr_${ulid()}`;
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
    [`auth_${ulid()}`, userId, EMAIL, PASSWORD_HASH, NOW],
  );
  return userId;
}

async function seedEnabledFactor(
  userId: string,
  codeHash: string,
): Promise<string> {
  const factorId = `mfa_${ulid()}`;
  await pool.query(
    `INSERT INTO user_mfa_factors (
       factor_id, user_account_id, secret_key_id, secret_ciphertext,
       status, created_at, updated_at
     ) VALUES ($1, $2, 'test-key', 'ciphertext', 'enabled', $3, $3)`,
    [factorId, userId, NOW],
  );
  await pool.query(
    `INSERT INTO user_mfa_recovery_codes (user_account_id, code_hash, created_at)
     VALUES ($1, $2, $3)`,
    [userId, codeHash, NOW],
  );
  return factorId;
}

async function seedPendingFactor(userId: string): Promise<string> {
  const factorId = `mfa_${ulid()}`;
  await pool.query(
    `INSERT INTO user_mfa_factors (
       factor_id, user_account_id, secret_key_id, secret_ciphertext,
       status, created_at, updated_at
     ) VALUES ($1, $2, 'test-key', 'ciphertext', 'pending', $3, $3)`,
    [factorId, userId, NOW],
  );
  return factorId;
}
function recoveryProof(codeHash: string): MfaSessionProof {
  return { kind: 'recovery', codeHash };
}

async function createWebSession(
  userId: string,
  mfaProof?: MfaSessionProof,
  expectedPasswordHash = PASSWORD_HASH,
  repository = webSessions,
): Promise<boolean> {
  const now = new Date(NOW);
  return repository.createWebSession({
    sessionId: `wbs_${ulid()}`,
    userId,
    expectedPasswordHash,
    token: {
      raw: 'raw-web-session-token',
      hash: tokenHash(),
      expiresAt: new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000),
    },
    now,
    ...(mfaProof === undefined ? {} : { mfaProof }),
  });
}

async function createRefreshSession(userId: string): Promise<{
  tokenId: string;
  tokenHash: string;
  familyId: string;
}> {
  const tokenId = `rft_${ulid()}`;
  const hash = tokenHash();
  const familyId = `rfs_${ulid()}`;
  await refreshSessions.createRefreshSession({
    userId,
    token: {
      id: tokenId,
      familyId,
      raw: 'raw-refresh-token',
      hash,
      expiresAt: new Date(NOW.getTime() + 30 * 24 * 60 * 60 * 1000),
    },
    issuedAt: NOW,
    expectedPasswordHash: PASSWORD_HASH,
  });
  return { tokenId, tokenHash: hash, familyId };
}

function delivery(
  kind:
    | 'mfa_enabled_notification'
    | 'mfa_removed_notification'
    | 'mfa_recovery_codes_regenerated_notification',
): QueueEmailDeliveryRequestInput {
  return {
    kind,
    payload: { email: EMAIL },
    createdAt: NOW,
  };
}

describe('MFA session persistence on PostgreSQL', () => {
  it('stores the enrollment step and revokes earlier sessions in one transaction', async () => {
    const userId = await seedAccount();
    const {
      tokenHash: refreshTokenHash,
      tokenId: refreshTokenId,
      familyId,
    } = await createRefreshSession(userId);
    await createRefreshSession(userId);
    const webSessionHash = tokenHash();
    await expect(
      webSessions.createWebSession({
        sessionId: `wbs_${ulid()}`,
        userId,
        expectedPasswordHash: PASSWORD_HASH,
        token: {
          raw: 'raw-web-session-token',
          hash: webSessionHash,
          expiresAt: new Date(NOW.getTime() + 30 * 24 * 60 * 60 * 1000),
        },
        now: NOW,
      }),
    ).resolves.toBe(true);
    await expect(createWebSession(userId)).resolves.toBe(true);
    const factorId = await seedPendingFactor(userId);
    const enrollmentStep = Math.floor(Date.now() / 30_000);
    const confirmationNotice = delivery('mfa_enabled_notification');
    await expect(
      mfa.confirmFactor({
        factorId,
        userId,
        email: EMAIL,
        totpStep: enrollmentStep,
        recoveryCodeHashes: Array.from({ length: 8 }, tokenHash),
        emailDelivery: confirmationNotice,
        now: NOW,
      }),
    ).resolves.toBe(true);

    const factor = await pool.query<{
      status: string;
      last_totp_step: string | null;
    }>(
      `SELECT status, last_totp_step::text AS last_totp_step
       FROM user_mfa_factors WHERE user_account_id = $1`,
      [userId],
    );
    expect(factor.rows).toEqual([
      { status: 'enabled', last_totp_step: enrollmentStep.toString() },
    ]);
    await expect(mfa.readRecoveryCodeStatus(userId)).resolves.toMatchObject({
      remaining: 8,
    });
    const notifications = await pool.query<{ kind: string }>(
      'SELECT kind FROM email_delivery_requests WHERE kind = $1 AND created_at = $2',
      [confirmationNotice.kind, confirmationNotice.createdAt],
    );
    expect(notifications.rows).toEqual([{ kind: 'mfa_enabled_notification' }]);
    const revokedSessions = await pool.query<{ revoked_at: Date | null }>(
      `SELECT revoked_at FROM web_sessions WHERE user_account_id = $1
       UNION ALL
       SELECT revoked_at FROM refresh_tokens WHERE user_account_id = $1`,
      [userId],
    );
    expect(revokedSessions.rows).toHaveLength(4);
    expect(
      revokedSessions.rows.every(
        ({ revoked_at }) => revoked_at instanceof Date,
      ),
    ).toBe(true);
    await expect(
      refreshSessions.rotateRefreshToken({
        tokenId: refreshTokenId,
        tokenHash: refreshTokenHash,
        successor: {
          id: `rft_${ulid()}`,
          familyId,
          raw: 'successor-refresh-token',
          hash: tokenHash(),
          expiresAt: new Date(NOW.getTime() + 60 * 24 * 60 * 60 * 1000),
        },
        now: new Date(NOW.getTime() + 1),
      }),
    ).resolves.toMatchObject({ kind: 'invalid', reason: 'revoked' });
    await expect(
      webSessions.findExchangeableWebSession({
        tokenHash: webSessionHash,
        now: new Date(NOW.getTime() + 1),
      }),
    ).resolves.toBeUndefined();

    const reusedStep = {
      kind: 'totp',
      factorId,
      step: enrollmentStep,
    } satisfies MfaSessionProof;
    await expect(createWebSession(userId, reusedStep)).resolves.toBe(false);
    await expect(
      refreshSessions.createRefreshSession({
        userId,
        token: {
          id: `rft_${ulid()}`,
          familyId: `rfs_${ulid()}`,
          raw: 'replayed-refresh-token',
          hash: tokenHash(),
          expiresAt: new Date(NOW.getTime() + 30 * 24 * 60 * 60 * 1000),
        },
        issuedAt: NOW,
        expectedPasswordHash: PASSWORD_HASH,
        mfaProof: reusedStep,
      }),
    ).resolves.toBe(false);
    const recoveryStatus = await mfa.readRecoveryCodeStatus(userId);
    if (recoveryStatus === undefined)
      throw new Error('expected enabled factor');
    await expect(
      mfa.replaceRecoveryCodes({
        userId,
        factorId,
        email: EMAIL,
        expectedPasswordHash: PASSWORD_HASH,
        version: recoveryStatus.version,
        totpStep: enrollmentStep,
        recoveryCodeHashes: Array.from({ length: 8 }, tokenHash),
        emailDelivery: delivery('mfa_recovery_codes_regenerated_notification'),
        now: NOW,
      }),
    ).resolves.toBe('invalid');
    await expect(
      mfa.removeFactor({
        factorId,
        userId,
        email: EMAIL,
        expectedPasswordHash: PASSWORD_HASH,
        totpStep: enrollmentStep,
        emailDelivery: delivery('mfa_removed_notification'),
        now: NOW,
      }),
    ).resolves.toBe(false);
    await expect(mfa.readRecoveryCodeStatus(userId)).resolves.toEqual(
      recoveryStatus,
    );
    await expect(
      createWebSession(userId, { ...reusedStep, step: enrollmentStep + 1 }),
    ).resolves.toBe(true);
  });

  it('rolls back the enrollment watermark, recovery codes, and revocations if its notice cannot be queued', async () => {
    const userId = await seedAccount();
    await createRefreshSession(userId);
    await createWebSession(userId);
    const factorId = await seedPendingFactor(userId);
    const notice = delivery('mfa_enabled_notification');
    const secrets = createCliRuntimeSecretProvider().getSnapshot().emailOutbox;
    const failingRepository = new PostgresAuthMfaRepository(
      client,
      createDatabaseTestEmailOutbox(secrets, new FailingEmailRequests()),
    );

    await expect(
      failingRepository.confirmFactor({
        factorId,
        userId,
        email: EMAIL,
        totpStep: Math.floor(Date.now() / 30_000),
        recoveryCodeHashes: Array.from({ length: 8 }, tokenHash),
        emailDelivery: notice,
        now: NOW,
      }),
    ).rejects.toThrow('email delivery request store is unavailable');
    await expect(
      pool.query(
        `SELECT status, last_totp_step::text AS last_totp_step
         FROM user_mfa_factors WHERE user_account_id = $1`,
        [userId],
      ),
    ).resolves.toMatchObject({
      rows: [{ status: 'pending', last_totp_step: null }],
    });
    await expect(
      pool.query(
        'SELECT code_hash FROM user_mfa_recovery_codes WHERE user_account_id = $1',
        [userId],
      ),
    ).resolves.toHaveProperty('rowCount', 0);
    await expect(
      pool.query(
        `SELECT revoked_at FROM web_sessions WHERE user_account_id = $1
         UNION ALL
         SELECT revoked_at FROM refresh_tokens WHERE user_account_id = $1`,
        [userId],
      ),
    ).resolves.toMatchObject({
      rows: [
        expect.objectContaining({ revoked_at: null }),
        expect.objectContaining({ revoked_at: null }),
      ],
    });
    await expect(
      pool.query(
        'SELECT id FROM email_delivery_requests WHERE kind = $1 AND created_at = $2',
        [notice.kind, notice.createdAt],
      ),
    ).resolves.toHaveProperty('rowCount', 0);
  });

  it('rolls back an unqueued replacement and lets only one request replace the same set', async () => {
    const userId = await seedAccount();
    expect(await createWebSession(userId)).toBe(true);
    const oldCodeHash = 'a'.repeat(64);
    const factorId = await seedEnabledFactor(userId, oldCodeHash);
    const initial = await mfa.readRecoveryCodeStatus(userId);
    if (initial === undefined) throw new Error('expected an enabled factor');
    expect(initial.remaining).toBe(1);

    const totpStep = Math.floor(Date.now() / 30_000);
    const notice = delivery('mfa_recovery_codes_regenerated_notification');
    const input = {
      userId,
      factorId,
      email: EMAIL,
      expectedPasswordHash: PASSWORD_HASH,
      version: initial.version,
      totpStep,
      recoveryCodeHashes: Array.from({ length: 8 }, tokenHash),
      emailDelivery: notice,
      now: NOW,
    };
    const secrets = createCliRuntimeSecretProvider().getSnapshot().emailOutbox;
    const failingRepository = new PostgresAuthMfaRepository(
      client,
      createDatabaseTestEmailOutbox(secrets, new FailingEmailRequests()),
    );
    await expect(failingRepository.replaceRecoveryCodes(input)).rejects.toThrow(
      'email delivery request store is unavailable',
    );
    await expect(mfa.readRecoveryCodeStatus(userId)).resolves.toEqual(initial);

    const other = {
      ...input,
      recoveryCodeHashes: Array.from({ length: 8 }, tokenHash),
    };
    const outcomes = await Promise.all([
      mfa.replaceRecoveryCodes(input),
      mfa.replaceRecoveryCodes(other),
    ]);
    // Both requests present the same version and TOTP step, so the request
    // that loses the race is answered as a retry of the committed replacement.
    expect(outcomes.toSorted()).toEqual(['already_regenerated', 'replaced']);
    const after = await mfa.readRecoveryCodeStatus(userId);
    if (after === undefined) throw new Error('expected an enabled factor');
    expect(after.remaining).toBe(8);
    expect(after.version).not.toBe(initial.version);
    await expect(
      createWebSession(userId, recoveryProof(oldCodeHash)),
    ).resolves.toBe(false);
    const [winner, loser] =
      outcomes[0] === 'replaced' ? [input, other] : [other, input];
    const [winningCode] = winner.recoveryCodeHashes;
    const [losingCode] = loser.recoveryCodeHashes;
    if (winningCode === undefined || losingCode === undefined)
      throw new Error('missing test codes');
    await expect(
      createWebSession(userId, recoveryProof(losingCode)),
    ).resolves.toBe(false);
    await expect(
      createWebSession(userId, recoveryProof(winningCode)),
    ).resolves.toBe(true);
    await expect(mfa.readRecoveryCodeStatus(userId)).resolves.toEqual({
      remaining: 7,
      version: after.version,
    });
    expect(
      await pool.query(
        'SELECT revoked_at FROM web_sessions WHERE user_account_id = $1',
        [userId],
      ),
    ).toMatchObject({ rows: [{ revoked_at: null }, { revoked_at: null }] });
    const notices = await pool.query(
      'SELECT kind FROM email_delivery_requests WHERE kind = $1 AND created_at = $2',
      [notice.kind, notice.createdAt],
    );
    expect(notices.rows).toEqual([{ kind: notice.kind }]);
  });

  it('accepts a TOTP step once across concurrent sessions and subsequent factor removal', async () => {
    const userId = await seedAccount();
    const factorId = await seedEnabledFactor(userId, 'a'.repeat(64));
    const totpStep = Math.floor(Date.now() / 30_000);
    const proof = {
      kind: 'totp',
      factorId,
      step: totpStep,
    } satisfies MfaSessionProof;

    await expect(
      createWebSession(userId, proof, 'stale password hash'),
    ).resolves.toBe(false);
    const outcomes = await Promise.all([
      createWebSession(userId, proof),
      createWebSession(userId, proof),
    ]);
    expect(outcomes.filter(Boolean)).toHaveLength(1);
    const removal = {
      factorId,
      userId,
      email: EMAIL,
      emailDelivery: delivery('mfa_removed_notification'),
      now: NOW,
    };
    await expect(mfa.removeFactor({ ...removal, totpStep })).resolves.toBe(
      false,
    );
    await expect(
      mfa.removeFactor({ ...removal, totpStep: totpStep + 1 }),
    ).resolves.toBe(true);
  });

  it('rejects a TOTP proof that leaves tolerance while waiting for the factor lock', async () => {
    const userId = await seedAccount();
    const factorId = await seedEnabledFactor(userId, 'b'.repeat(64));
    let databaseNow = new Date(101 * 30_000);
    const delayedSessions = new PostgresWebSessionRepository(
      withAuthDatabaseClock(client, () => databaseNow),
    );
    const holder = await pool.connect();
    let admission: Promise<boolean> | undefined;
    try {
      await holder.query('BEGIN');
      await holder.query(
        'SELECT factor_id FROM user_mfa_factors WHERE factor_id = $1 FOR UPDATE',
        [factorId],
      );
      const { rows } = await holder.query<{ pid: number }>(
        'SELECT pg_backend_pid() AS pid',
      );
      const holderPid = rows[0]?.pid;
      if (holderPid === undefined) throw new Error('lock holder pid missing');

      admission = createWebSession(
        userId,
        { kind: 'totp', factorId, step: 100 },
        PASSWORD_HASH,
        delayedSessions,
      );
      await waitForBlockedBy(pool, holderPid);
      databaseNow = new Date(102 * 30_000);
      await holder.query('COMMIT');

      await expect(admission).resolves.toBe(false);
      const factor = await pool.query<{ last_totp_step: string | null }>(
        'SELECT last_totp_step::text FROM user_mfa_factors WHERE factor_id = $1',
        [factorId],
      );
      expect(factor.rows[0]?.last_totp_step).toBeNull();
      const sessions = await pool.query(
        'SELECT id FROM web_sessions WHERE user_account_id = $1',
        [userId],
      );
      expect(sessions.rows).toEqual([]);
    } finally {
      await holder.query('ROLLBACK').catch(() => undefined);
      holder.release();
      if (admission !== undefined) await admission.catch(() => undefined);
    }
  });

  it('allows only one concurrent Web Session to consume a Recovery Code', async () => {
    const userId = await seedAccount();
    const codeHash = createHash('sha256').update('one-time-code').digest('hex');
    await seedEnabledFactor(userId, codeHash);

    const outcomes = await Promise.all([
      createWebSession(userId, recoveryProof(codeHash)),
      createWebSession(userId, recoveryProof(codeHash)),
    ]);

    expect(outcomes.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))).toEqual([
      false,
      true,
    ]);
    const rows = await pool.query(
      'SELECT id FROM web_sessions WHERE user_account_id = $1',
      [userId],
    );
    expect(rows.rowCount).toBe(1);
    const recovery = await pool.query<{ consumed_at: Date | null }>(
      `SELECT consumed_at FROM user_mfa_recovery_codes
       WHERE user_account_id = $1 AND code_hash = $2`,
      [userId, codeHash],
    );
    expect(recovery.rows[0]?.consumed_at).toBeInstanceOf(Date);
  });

  it('allows only one concurrent Refresh Session to consume a Recovery Code', async () => {
    const userId = await seedAccount();
    const codeHash = createHash('sha256')
      .update('another-one-time-code')
      .digest('hex');
    await seedEnabledFactor(userId, codeHash);
    const proof = recoveryProof(codeHash);

    const outcomes = await Promise.all(
      [1, 2].map((index) =>
        refreshSessions.createRefreshSession({
          userId,
          token: {
            id: `rft_${ulid()}`,
            familyId: `rfs_${ulid()}`,
            raw: `raw-refresh-token-${index}`,
            hash: tokenHash(),
            expiresAt: new Date(NOW.getTime() + 30 * 24 * 60 * 60 * 1000),
          },
          issuedAt: NOW,
          expectedPasswordHash: PASSWORD_HASH,
          mfaProof: proof,
        }),
      ),
    );

    expect(outcomes.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))).toEqual([
      false,
      true,
    ]);
    const rows = await pool.query(
      'SELECT id FROM refresh_tokens WHERE user_account_id = $1',
      [userId],
    );
    expect(rows.rowCount).toBe(1);
  });

  it('rolls back MFA removal if its notice cannot be queued, then revokes both session types atomically', async () => {
    const userId = await seedAccount();
    await createRefreshSession(userId);
    await createWebSession(userId);
    const codeHash = createHash('sha256')
      .update('unused-recovery-code')
      .digest('hex');
    const factorId = await seedEnabledFactor(userId, codeHash);
    const notice = delivery('mfa_removed_notification');

    const secrets = createCliRuntimeSecretProvider().getSnapshot().emailOutbox;
    const failingRepository = new PostgresAuthMfaRepository(
      client,
      createDatabaseTestEmailOutbox(secrets, new FailingEmailRequests()),
    );
    await expect(
      failingRepository.removeFactor({
        factorId,
        userId,
        email: EMAIL,
        expectedPasswordHash: PASSWORD_HASH,
        emailDelivery: notice,
        now: NOW,
      }),
    ).rejects.toThrow('email delivery request store is unavailable');

    expect(
      await pool.query(
        'SELECT factor_id FROM user_mfa_factors WHERE user_account_id = $1',
        [userId],
      ),
    ).toHaveProperty('rowCount', 1);
    expect(
      await pool.query(
        'SELECT revoked_at FROM web_sessions WHERE user_account_id = $1',
        [userId],
      ),
    ).toMatchObject({ rows: [expect.objectContaining({ revoked_at: null })] });
    expect(
      await pool.query(
        'SELECT revoked_at FROM refresh_tokens WHERE user_account_id = $1',
        [userId],
      ),
    ).toMatchObject({ rows: [expect.objectContaining({ revoked_at: null })] });

    await expect(
      mfa.removeFactor({
        factorId,
        userId,
        email: EMAIL,
        expectedPasswordHash: PASSWORD_HASH,
        emailDelivery: notice,
        now: NOW,
      }),
    ).resolves.toBe(true);
    const remaining = await pool.query(
      'SELECT factor_id FROM user_mfa_factors WHERE user_account_id = $1',
      [userId],
    );
    expect(remaining.rowCount).toBe(0);
    const sessions = await pool.query<{ revoked_at: Date | null }>(
      `SELECT revoked_at FROM web_sessions WHERE user_account_id = $1
       UNION ALL
       SELECT revoked_at FROM refresh_tokens WHERE user_account_id = $1`,
      [userId],
    );
    expect(sessions.rows).toHaveLength(2);
    expect(
      sessions.rows.every(({ revoked_at }) => revoked_at instanceof Date),
    ).toBe(true);
    const notices = await pool.query<{ kind: string }>(
      'SELECT kind FROM email_delivery_requests WHERE kind = $1 AND created_at = $2',
      [notice.kind, notice.createdAt],
    );
    expect(notices.rows).toEqual([{ kind: 'mfa_removed_notification' }]);
  });
});
