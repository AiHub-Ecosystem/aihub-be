import {
  type QueryResultValue,
  ScriptedPrisma,
} from '@/modules/persistence/testing/query-fake-client';
import { PostgresRefreshSessionRepository } from './postgres-refresh-session.repository';

/**
 * `ScriptedPrisma` records every statement with the transaction that issued it:
 * `0` for a statement on the client itself, then one number per transaction.
 * That is what makes "one durable step" checkable here — a mutation claimed to
 * ride one transaction is only in it while its statement carries the same
 * number. The database lane proves the locks and the engine's rollback; this
 * proves which statements make up each step.
 */

const input = {
  now: new Date('2026-09-19T00:00:00.000Z'),
};

const refreshToken = {
  id: 'rft_01J00000000000000000000000',
  familyId: 'rfs_01J00000000000000000000000',
  raw: 'refresh-token',
  hash: 'b'.repeat(64),
  expiresAt: new Date('2026-10-19T00:00:00.000Z'),
};

const USER_ID = 'usr_01J00000000000000000000000';

type LockedRefreshTokenOverrides = {
  readonly usedAt?: Date | null;
  readonly usedAfter?: boolean;
  readonly revokedAt?: Date | null;
};

function repositoryOver(
  script: ScriptedPrisma,
): PostgresRefreshSessionRepository {
  return new PostgresRefreshSessionRepository(script.client());
}

function allArgs(script: ScriptedPrisma): string {
  return JSON.stringify(script.statements.map(({ args }) => args));
}

/**
 * The statements a rotation issues before it holds the token: the token's
 * account, then that account's lock (ADR-0025). The token read follows.
 */
function accountLocked(): QueryResultValue[] {
  return [[{ user_account_id: USER_ID }], [{ status: 'active' }]];
}

function lockedTokenRow(overrides: LockedRefreshTokenOverrides = {}) {
  return {
    id: refreshToken.id,
    familyId: refreshToken.familyId,
    userAccountId: USER_ID,
    expiresAt: refreshToken.expiresAt,
    usedAt: null,
    revokedAt: null,
    status: 'active',
    usedAfter: false,
    ...overrides,
  };
}

function successorToken() {
  return {
    ...refreshToken,
    id: 'rft_01J00000000000000000000001',
    raw: 'successor-token',
    hash: 'c'.repeat(64),
    expiresAt: new Date('2026-11-18T00:00:00.000Z'),
  };
}

function rotateScripted(
  script: ScriptedPrisma,
  tokenOverrides: LockedRefreshTokenOverrides = {},
) {
  script.inside = [...accountLocked(), [lockedTokenRow(tokenOverrides)]];
  return repositoryOver(script).rotateRefreshToken({
    tokenId: refreshToken.id,
    tokenHash: refreshToken.hash,
    successor: successorToken(),
    now: input.now,
  });
}

describe('PostgresRefreshSessionRepository', () => {
  it('persists only the refresh hash and rotates under a row lock', async () => {
    const script = new ScriptedPrisma();
    const repository = repositoryOver(script);

    script.inside = [
      [{ status: 'active' }],
      { passwordHash: 'verified-hash' },
      [],
    ];
    await expect(
      repository.createRefreshSession({
        userId: USER_ID,
        token: refreshToken,
        issuedAt: input.now,
        expectedPasswordHash: 'verified-hash',
      }),
    ).resolves.toBe(true);
    const created = script.statements.find(
      ({ name }) => name === 'refreshToken.create',
    );
    expect(JSON.stringify(created?.args)).toContain(refreshToken.hash);
    expect(allArgs(script)).not.toContain(refreshToken.raw);

    await expect(rotateScripted(script)).resolves.toEqual({
      kind: 'rotated',
      userId: USER_ID,
    });
  });

  it('refuses a session whose verified password is no longer the stored one', async () => {
    const script = new ScriptedPrisma();
    script.inside = [[{ status: 'active' }], { passwordHash: 'reset-hash' }];

    await expect(
      repositoryOver(script).createRefreshSession({
        userId: USER_ID,
        token: refreshToken,
        issuedAt: input.now,
        expectedPasswordHash: 'verified-hash',
      }),
    ).resolves.toBe(false);

    expect(script.statements.map(({ name }) => name)).not.toContain(
      'refreshToken.create',
    );
  });

  it('commits the rotation and its successor in one transaction', async () => {
    const script = new ScriptedPrisma();
    await expect(rotateScripted(script)).resolves.toEqual({
      kind: 'rotated',
      userId: USER_ID,
    });

    // The consumption and the successor ride ONE transaction, so a failure
    // storing the successor leaves the presented token unspent and exchangeable
    // again rather than stranding the caller with neither.
    expect(script.opened).toBe(1);
    expect(
      script.statements.every(({ transaction }) => transaction === 1),
    ).toBe(true);
    expect(allArgs(script)).not.toContain('successor-token');
  });

  it('reissues a successor for the most recently used token inside the grace window', async () => {
    const script = new ScriptedPrisma();
    await expect(
      rotateScripted(script, { usedAt: input.now }),
    ).resolves.toEqual({ kind: 'grace_rotated', userId: USER_ID });

    // The unacknowledged successor is revoked instead of being left as a
    // second live head beside the retry's successor.
    expect(
      script.statements.find(({ name }) => name === 'refreshToken.updateMany'),
    ).toMatchObject({
      name: 'refreshToken.updateMany',
      args: [
        {
          where: {
            familyId: refreshToken.familyId,
            usedAt: null,
            revokedAt: null,
          },
          data: { revokedAt: input.now },
        },
      ],
    });
    expect(script.opened).toBe(1);
    expect(allArgs(script)).not.toContain('successor-token');
  });

  it('revokes the family when the used token is no longer the most recent', async () => {
    const script = new ScriptedPrisma();
    await expect(
      rotateScripted(script, { usedAt: input.now, usedAfter: true }),
    ).resolves.toEqual({ kind: 'invalid', reason: 'used' });

    const updates = script.statements
      .filter(({ name }) => name === 'refreshToken.updateMany')
      .map(({ args }) => args[0]);
    expect(updates).toContainEqual({
      where: { familyId: refreshToken.familyId, revokedAt: null },
      data: { revokedAt: input.now },
    });
    expect(
      script.statements.some(({ name }) => name === 'refreshToken.create'),
    ).toBe(false);
  });

  it('revokes a whole family for a known stale token and ignores unknown logout tokens', async () => {
    const script = new ScriptedPrisma();
    script.inside = [
      [{ user_account_id: USER_ID }],
      [{ status: 'active' }],
      [{ family_id: refreshToken.familyId }],
    ];

    await repositoryOver(script).revokeRefreshFamilyByTokenHash({
      tokenHash: refreshToken.hash,
      now: input.now,
    });
    expect(script.statements).toHaveLength(4);
    expect(script.statements.map(({ name }) => name)).toEqual([
      'SELECT user_account_id FROM refresh_tokens WHERE token_hash = $1',
      'SELECT status FROM user_accounts WHERE id = $1 FOR UPDATE',
      expect.stringContaining('FOR UPDATE'),
      'refreshToken.updateMany',
    ]);
    expect(script.statements[3]).toMatchObject({
      name: 'refreshToken.updateMany',
      args: [
        {
          where: { familyId: refreshToken.familyId, revokedAt: null },
          data: { revokedAt: input.now },
        },
      ],
    });

    const unknown = new ScriptedPrisma();
    unknown.inside = [[]];
    await expect(
      repositoryOver(unknown).revokeRefreshFamilyByTokenHash({
        tokenHash: 'd'.repeat(64),
        now: input.now,
      }),
    ).resolves.toBeUndefined();
    expect(unknown.statements).toHaveLength(1);
  });

  it('maps malformed refresh projections to a safe invalid result', async () => {
    const script = new ScriptedPrisma();
    script.outside = [
      {
        id: refreshToken.id,
        familyId: refreshToken.familyId,
        userAccountId: USER_ID,
        expiresAt: 'not-a-date',
        usedAt: null,
        revokedAt: null,
      },
    ];

    await expect(
      repositoryOver(script).findRefreshTokenByHash(refreshToken.hash),
    ).resolves.toBeUndefined();
  });
});
