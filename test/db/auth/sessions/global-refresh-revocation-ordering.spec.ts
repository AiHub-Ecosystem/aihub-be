import type { Pool } from 'pg';
import { ulid } from 'ulid';

import { createOperatorAuthClient } from '@/cli/clients/operator/operator-auth-client';
import { postgresTimeoutKind } from '@/common/postgres/postgres-timeout-error';
import { ARGON2ID_DUMMY_HASH } from '@/modules/auth/local-credentials/application/argon2id-parameters';
import { PostgresUserAccountStatusRepository } from '@/modules/auth/shared/infrastructure/persistence/postgres-user-account-status.repository';
import type { IssuedRefreshToken } from '@/modules/auth/web-sessions/application/refresh/refresh-token.port';
import { PostgresRefreshSessionRepository } from '@/modules/auth/web-sessions/infrastructure/postgres-refresh-session.repository';
import { invalidateAllInvitations } from '@/modules/identity/invitations/infrastructure/postgres-invitation-credentials';
import {
  createTestPool,
  resetIdentityTables,
  testDatabaseUrl,
  waitForBlockedBy,
} from '../../shared/database';
import {
  pauseAtStatement,
  pauseBeforeCommit,
  racePausedFirst,
} from '../pause-before-commit';
import {
  type PostgresAuthClient,
  createPostgresAuthClient,
} from '../postgres-auth.client';
import { issueRefreshToken } from '../refresh-token-fixture';

/*
 * Emergency global Refresh Session revocation against concurrent rotation
 * (#2163, ADR-0217). A family whose rows committed before the command takes
 * its lock is covered, successors included.
 */

const NOW = new Date('2099-01-01T00:00:00.000Z');
const LATER = new Date(NOW.getTime() + 1);
const DAY = 24 * 60 * 60 * 1000;
const OPERATOR = 'operator_alice';

let pool: Pool;
let client: PostgresAuthClient;
let refreshSessions: PostgresRefreshSessionRepository;
let statuses: PostgresUserAccountStatusRepository;
let operatorId: string;

beforeAll(async () => {
  pool = createTestPool();
  client = createPostgresAuthClient(testDatabaseUrl());
  refreshSessions = new PostgresRefreshSessionRepository(client);
  statuses = new PostgresUserAccountStatusRepository(
    client,
    invalidateAllInvitations,
  );
});

afterAll(async () => {
  await client.close();
  await pool.end();
});

beforeEach(async () => {
  await resetIdentityTables(pool);
  await pool.query('TRUNCATE TABLE refresh_tokens CASCADE');
  operatorId = await seedAccount(OPERATOR);
});

function newRefreshToken(familyId?: string): IssuedRefreshToken {
  return issueRefreshToken(new Date(NOW.getTime() + 30 * DAY), familyId);
}

async function seedAccount(username: string): Promise<string> {
  const userId = `usr_${ulid()}`;
  await pool.query(
    `INSERT INTO user_accounts (id, username, status, created_at, updated_at)
     VALUES ($1, $2, 'active', $3, $3)`,
    [userId, username, NOW],
  );
  return userId;
}

/** One open Refresh Token Family of a single token, on a new account by default. */
async function seedFamily(owner?: string): Promise<{
  readonly userId: string;
  readonly token: IssuedRefreshToken;
}> {
  const userId = owner ?? (await seedAccount(`user-${ulid().toLowerCase()}`));
  const token = newRefreshToken();
  await pool.query(
    `INSERT INTO refresh_tokens (
       id, family_id, user_account_id, token_hash, issued_at, expires_at
     ) VALUES ($1, $2, $3, $4, $5, $6)`,
    [token.id, token.familyId, userId, token.hash, NOW, token.expiresAt],
  );
  return { userId, token };
}

/** An account with a password identity and no Refresh Session yet. */
async function seedSignInAccount(): Promise<string> {
  const userId = await seedAccount(`user-${ulid().toLowerCase()}`);
  await pool.query(
    `INSERT INTO auth_identities (
       id, user_account_id, provider, canonical_email, password_hash,
       created_at, updated_at
     ) VALUES ($1, $2, 'password', $3, $4, $5, $5)`,
    [
      `auth_${ulid()}`,
      userId,
      `${userId.toLowerCase()}@example.com`,
      ARGON2ID_DUMMY_HASH,
      NOW,
    ],
  );
  return userId;
}

function login(
  repository: PostgresRefreshSessionRepository,
  userId: string,
  token: IssuedRefreshToken,
) {
  return repository.createRefreshSession({
    userId,
    token,
    issuedAt: LATER,
    expectedPasswordHash: ARGON2ID_DUMMY_HASH,
  });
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
    now: LATER,
  });
}

function revokeAll(repository: PostgresUserAccountStatusRepository) {
  return repository.revokeAllRefreshSessions({
    actorUsername: OPERATOR,
    requestId: `req_${ulid()}`,
    occurredAt: LATER,
  });
}

/** Holds a rotation after it stores `successor`, then revokes behind it. */
function revokeWhileRotating(
  token: IssuedRefreshToken,
  successor: IssuedRefreshToken,
) {
  return racePausedFirst(
    pool,
    client,
    (pausedClient) =>
      rotate(
        new PostgresRefreshSessionRepository(pausedClient),
        token,
        successor,
      ),
    () => revokeAll(statuses),
  );
}

async function openTokens(): Promise<number> {
  const result = await pool.query<{ open: string }>(
    'SELECT COUNT(*)::text AS open FROM refresh_tokens WHERE revoked_at IS NULL',
  );
  return Number(result.rows[0]?.open ?? 0);
}

describe('global Refresh Session revocation and concurrent rotation (#2163)', () => {
  it.each(['another account', 'the same account'] as const)(
    'revokes a successor whose rotation commits while the revocation waits, with another family on %s',
    async (otherOwner) => {
      const rotating = await seedFamily();
      const other = await seedFamily(
        otherOwner === 'the same account' ? rotating.userId : undefined,
      );
      const successor = newRefreshToken(rotating.token.familyId);

      const [rotation, revocation] = await revokeWhileRotating(
        rotating.token,
        successor,
      );

      expect(rotation).toEqual({ kind: 'rotated', userId: rotating.userId });
      // The used predecessor, its successor, and the other family's token.
      expect(revocation).toEqual({
        kind: 'revoked',
        revokedCount: 3,
        webSessionCount: 0,
      });
      expect(await openTokens()).toBe(0);
      for (const token of [successor, other.token]) {
        await expect(rotate(refreshSessions, token)).resolves.toEqual({
          kind: 'invalid',
          reason: 'revoked',
        });
      }
    },
  );

  it('refuses a rotation that waits behind the revocation', async () => {
    const rotating = await seedFamily();

    const [revocation, rotation] = await racePausedFirst(
      pool,
      client,
      (pausedClient) =>
        revokeAll(
          new PostgresUserAccountStatusRepository(
            pausedClient,
            invalidateAllInvitations,
          ),
        ),
      () => rotate(refreshSessions, rotating.token),
    );

    expect(revocation).toEqual({
      kind: 'revoked',
      revokedCount: 1,
      webSessionCount: 0,
    });
    expect(rotation).toEqual({ kind: 'invalid', reason: 'revoked' });
    expect(await openTokens()).toBe(0);
  });

  it('covers a sign-in that commits while the revocation waits', async () => {
    const userId = await seedSignInAccount();
    const token = newRefreshToken();

    const [signedIn, revocation] = await racePausedFirst(
      pool,
      client,
      (pausedClient) =>
        login(
          new PostgresRefreshSessionRepository(pausedClient),
          userId,
          token,
        ),
      () => revokeAll(statuses),
    );

    expect(signedIn).toBe(true);
    expect(revocation).toEqual({
      kind: 'revoked',
      revokedCount: 1,
      webSessionCount: 0,
    });
    await expect(rotate(refreshSessions, token)).resolves.toEqual({
      kind: 'invalid',
      reason: 'revoked',
    });
  });

  it('leaves a sign-in that waits behind the revocation usable', async () => {
    const userId = await seedSignInAccount();
    const token = newRefreshToken();

    const [revocation, signedIn] = await racePausedFirst(
      pool,
      client,
      (pausedClient) =>
        revokeAll(
          new PostgresUserAccountStatusRepository(
            pausedClient,
            invalidateAllInvitations,
          ),
        ),
      () => login(refreshSessions, userId, token),
    );

    expect(revocation).toEqual({
      kind: 'revoked',
      revokedCount: 0,
      webSessionCount: 0,
    });
    expect(signedIn).toBe(true);
    await expect(rotate(refreshSessions, token)).resolves.toEqual({
      kind: 'rotated',
      userId,
    });
  });

  it("queues behind a rotation of the operator's own account instead of deadlocking", async () => {
    const own = await seedFamily(operatorId);
    const successor = newRefreshToken(own.token.familyId);
    // The rotation holds the operator's account and stops before it locks
    // its token, the point where a revocation holding the table would wait
    // for the account the audit row references.
    const gated = pauseAtStatement(
      client,
      (statement) =>
        statement.kind === 'raw' &&
        statement.text.includes('FOR UPDATE OF token'),
    );
    const rotating = rotate(
      new PostgresRefreshSessionRepository(gated.client),
      own.token,
      successor,
    );
    let revoking: ReturnType<typeof revokeAll> | undefined;
    try {
      await Promise.race([
        gated.reached,
        rotating.then(() => {
          throw new Error('the rotation finished before it locked its token');
        }),
      ]);
      revoking = revokeAll(statuses);
      await waitForBlockedBy(pool, gated.pid());
      gated.resume();

      await expect(Promise.all([rotating, revoking])).resolves.toEqual([
        { kind: 'rotated', userId: operatorId },
        { kind: 'revoked', revokedCount: 2, webSessionCount: 0 },
      ]);
      expect(await openTokens()).toBe(0);
    } finally {
      gated.resume();
      await Promise.allSettled([rotating, revoking]);
    }
  });

  it('gives up without revoking or recording when a writer outlasts the lock wait limit', async () => {
    const rotating = await seedFamily();
    const paused = pauseBeforeCommit(client);
    const rotation = rotate(
      new PostgresRefreshSessionRepository(paused.client),
      rotating.token,
    );
    // The command's own client, whose lock_timeout outlasts the transaction.
    const operator = await createOperatorAuthClient(testDatabaseUrl());
    try {
      await paused.locked;
      const failure = await revokeAll(
        new PostgresUserAccountStatusRepository(
          operator,
          invalidateAllInvitations,
        ),
      ).then(
        () => undefined,
        (error: unknown) => error,
      );
      expect(postgresTimeoutKind(failure)).toBe('lock_timeout');
    } finally {
      paused.release();
      await operator.close();
    }

    await expect(rotation).resolves.toEqual({
      kind: 'rotated',
      userId: rotating.userId,
    });
    expect(await openTokens()).toBe(2);
    const audits = await pool.query(
      "SELECT 1 FROM user_account_status_audits WHERE action = 'refresh_session.revoked_all'",
    );
    expect(audits.rowCount).toBe(0);
  });
});
