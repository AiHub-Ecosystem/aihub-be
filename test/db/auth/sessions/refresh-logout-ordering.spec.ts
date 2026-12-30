import type { Pool } from 'pg';
import { ulid } from 'ulid';

import type { IssuedRefreshToken } from '@/modules/auth/web-sessions/application/refresh/refresh-token.port';
import { PostgresRefreshSessionRepository } from '@/modules/auth/web-sessions/infrastructure/postgres-refresh-session.repository';
import {
  createTestPool,
  resetIdentityTables,
  testDatabaseUrl,
  waitForBlockedBy,
} from '../../shared/database';
import { racePausedFirst } from '../pause-before-commit';
import {
  type PostgresAuthClient,
  createPostgresAuthClient,
  withAuthDatabaseClock,
} from '../postgres-auth.client';
import { issueRefreshToken } from '../refresh-token-fixture';

const NOW = new Date();
const DAY = 24 * 60 * 60 * 1000;

let pool: Pool;
let client: PostgresAuthClient;
let refreshSessions: PostgresRefreshSessionRepository;
let admissionNow = new Date(NOW.getTime() + 1);

beforeAll(async () => {
  pool = createTestPool();
  client = withAuthDatabaseClock(
    createPostgresAuthClient(testDatabaseUrl()),
    () => admissionNow,
  );
  refreshSessions = new PostgresRefreshSessionRepository(client);
});

afterAll(async () => {
  await client.close();
  await pool.end();
});

beforeEach(async () => {
  admissionNow = new Date(NOW.getTime() + 1);
  await resetIdentityTables(pool);
});

function newRefreshToken(familyId?: string): IssuedRefreshToken {
  return issueRefreshToken(new Date(NOW.getTime() + 30 * DAY), familyId);
}

async function seedFamily(): Promise<{
  readonly userId: string;
  readonly predecessor: IssuedRefreshToken;
  readonly current: IssuedRefreshToken;
}> {
  const userId = `usr_${ulid()}`;
  const predecessor = newRefreshToken();
  const current = newRefreshToken(predecessor.familyId);
  await pool.query(
    `INSERT INTO user_accounts (id, username, status, created_at, updated_at)
     VALUES ($1, $2, 'active', $3, $3)`,
    [userId, `user-${userId.slice(4, 16).toLowerCase()}`, NOW],
  );
  await pool.query(
    `INSERT INTO refresh_tokens (
       id, family_id, user_account_id, token_hash, issued_at, expires_at, used_at
     ) VALUES ($1, $2, $3, $4, $5, $6, $7),
             ($8, $2, $3, $9, $5, $10, NULL)`,
    [
      predecessor.id,
      predecessor.familyId,
      userId,
      predecessor.hash,
      NOW,
      predecessor.expiresAt,
      NOW,
      current.id,
      current.hash,
      current.expiresAt,
    ],
  );
  return { userId, predecessor, current };
}

function rotate(
  repository: PostgresRefreshSessionRepository,
  token: IssuedRefreshToken,
  successor = newRefreshToken(token.familyId),
) {
  return repository.rotateRefreshToken({
    tokenId: token.id,
    tokenHash: token.hash,
    successor,
    now: new Date(NOW.getTime() + 1),
  });
}

function logout(
  repository: PostgresRefreshSessionRepository,
  token: IssuedRefreshToken,
) {
  return repository.revokeRefreshFamilyByTokenHash({
    tokenHash: token.hash,
    now: new Date(NOW.getTime() + 1),
  });
}

async function familyState(familyId: string) {
  const result = await pool.query<{
    readonly total: string;
    readonly open: string;
  }>(
    `SELECT COUNT(*)::text AS total,
            COUNT(*) FILTER (WHERE revoked_at IS NULL)::text AS open
     FROM refresh_tokens WHERE family_id = $1`,
    [familyId],
  );
  return {
    total: Number(result.rows[0]?.total ?? 0),
    open: Number(result.rows[0]?.open ?? 0),
  };
}

describe('Refresh Token logout and rotation ordering', () => {
  it('refuses rotation when the token expires while waiting for the account lock', async () => {
    const { userId, current } = await seedFamily();
    const expiry = new Date(NOW.getTime() + 500);
    await pool.query(
      'UPDATE refresh_tokens SET expires_at = $2 WHERE id = $1',
      [current.id, expiry],
    );
    const holder = await pool.connect();
    await holder.query('BEGIN');
    try {
      await holder.query(
        'SELECT id FROM user_accounts WHERE id = $1 FOR UPDATE',
        [userId],
      );
      const { rows } = await holder.query<{ pid: number }>(
        'SELECT pg_backend_pid() AS pid',
      );
      const holderPid = rows[0]?.pid;
      if (holderPid === undefined) throw new Error('lock holder pid missing');

      const successor = newRefreshToken(current.familyId);
      const rotation = rotate(refreshSessions, current, successor);
      await waitForBlockedBy(pool, holderPid);
      let expired = false;
      for (let attempt = 0; attempt < 100 && !expired; attempt += 1) {
        const result = await pool.query<{ expired: boolean }>(
          'SELECT expires_at <= clock_timestamp() AS expired FROM refresh_tokens WHERE id = $1',
          [current.id],
        );
        expired = result.rows[0]?.expired === true;
        if (!expired) {
          // real-timer-ok: wait for PostgreSQL's expiry while rotation is observed blocked.
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
      }
      expect(expired).toBe(true);
      admissionNow = expiry;
      await holder.query('COMMIT');
      await expect(rotation).resolves.toEqual({
        kind: 'invalid',
        reason: 'expired',
      });
      expect(await familyState(current.familyId)).toEqual({
        total: 2,
        open: 2,
      });
    } finally {
      holder.release(true);
    }
  });

  it('converges a lost refresh response for the latest used token', async () => {
    const { userId, predecessor, current } = await seedFamily();
    const firstSuccessor = newRefreshToken(current.familyId);
    admissionNow = new Date(NOW.getTime() + 1_000);
    await expect(
      rotate(refreshSessions, current, firstSuccessor),
    ).resolves.toEqual({ kind: 'rotated', userId });

    const retrySuccessor = newRefreshToken(current.familyId);
    admissionNow = new Date(NOW.getTime() + 5_000);
    await expect(
      rotate(refreshSessions, current, retrySuccessor),
    ).resolves.toEqual({ kind: 'grace_rotated', userId });

    const tokens = await pool.query<{
      id: string;
      used_at: Date | null;
      revoked_at: Date | null;
    }>(
      `SELECT id, used_at, revoked_at
       FROM refresh_tokens
       WHERE family_id = $1`,
      [current.familyId],
    );
    const byId = new Map(tokens.rows.map((token) => [token.id, token]));
    expect(byId.get(current.id)?.used_at).toBeInstanceOf(Date);
    expect(byId.get(current.id)?.revoked_at).toBeNull();
    expect(byId.get(firstSuccessor.id)?.used_at).toBeNull();
    expect(byId.get(firstSuccessor.id)?.revoked_at).toBeInstanceOf(Date);
    expect(byId.get(retrySuccessor.id)?.used_at).toBeNull();
    expect(byId.get(retrySuccessor.id)?.revoked_at).toBeNull();
    expect(
      tokens.rows.filter(
        (token) => token.used_at === null && token.revoked_at === null,
      ),
    ).toHaveLength(1);

    // An older token is not the family's latest used token, even inside the
    // time window, so its replay keeps the strict reuse response.
    await expect(rotate(refreshSessions, predecessor)).resolves.toEqual({
      kind: 'invalid',
      reason: 'used',
    });
    expect(await familyState(current.familyId)).toEqual({
      total: 4,
      open: 0,
    });
  });

  it('revokes the family when the latest token is replayed after the grace window', async () => {
    const { current } = await seedFamily();
    const successor = newRefreshToken(current.familyId);
    admissionNow = new Date(NOW.getTime() + 1_000);
    await rotate(refreshSessions, current, successor);

    admissionNow = new Date(NOW.getTime() + 32_000);
    await expect(rotate(refreshSessions, current)).resolves.toEqual({
      kind: 'invalid',
      reason: 'used',
    });
    expect(await familyState(current.familyId)).toEqual({
      total: 3,
      open: 0,
    });
  });

  it('revokes a successor when logout of a used predecessor waits behind rotation', async () => {
    const { userId, predecessor, current } = await seedFamily();
    const successor = newRefreshToken(current.familyId);

    const results = await racePausedFirst(
      pool,
      client,
      (pausedClient) =>
        rotate(
          new PostgresRefreshSessionRepository(pausedClient),
          current,
          successor,
        ),
      () => logout(refreshSessions, predecessor),
    );

    expect(results).toEqual([{ kind: 'rotated', userId }, undefined]);
    expect(await familyState(current.familyId)).toEqual({ total: 3, open: 0 });
    await expect(rotate(refreshSessions, successor)).resolves.toEqual({
      kind: 'invalid',
      reason: 'revoked',
    });
  });

  it('refuses rotation when logout of a used predecessor takes the account lock first', async () => {
    const { predecessor, current } = await seedFamily();

    const results = await racePausedFirst(
      pool,
      client,
      (pausedClient) =>
        logout(new PostgresRefreshSessionRepository(pausedClient), predecessor),
      () => rotate(refreshSessions, current),
    );

    expect(results).toEqual([
      undefined,
      { kind: 'invalid', reason: 'revoked' },
    ]);
    expect(await familyState(current.familyId)).toEqual({ total: 2, open: 0 });
  });

  it.each(['rotation', 'logout'] as const)(
    'preserves the same-token control when %s takes the account lock first',
    async (firstOperation) => {
      const { userId, current } = await seedFamily();
      const successor = newRefreshToken(current.familyId);
      const pausedRepository = (pausedClient: PostgresAuthClient) =>
        new PostgresRefreshSessionRepository(pausedClient);
      const results = await racePausedFirst<unknown, unknown>(
        pool,
        client,
        (pausedClient) =>
          firstOperation === 'rotation'
            ? rotate(pausedRepository(pausedClient), current, successor)
            : logout(pausedRepository(pausedClient), current),
        () =>
          firstOperation === 'rotation'
            ? logout(refreshSessions, current)
            : rotate(refreshSessions, current, successor),
      );

      expect(results).toEqual(
        firstOperation === 'rotation'
          ? [{ kind: 'rotated', userId }, undefined]
          : [undefined, { kind: 'invalid', reason: 'revoked' }],
      );
      // Only a rotation that wins the lock inserts the successor row.
      expect(await familyState(current.familyId)).toEqual({
        total: firstOperation === 'rotation' ? 3 : 2,
        open: 0,
      });
    },
  );
});
