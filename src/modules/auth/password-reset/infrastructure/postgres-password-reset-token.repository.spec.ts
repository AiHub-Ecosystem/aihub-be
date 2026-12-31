import { isRecord } from '@/common/is-record';
import { ARGON2ID_DUMMY_HASH } from '@/modules/auth/local-credentials/application/argon2id-parameters';
import { UNUSED_EMAIL_OUTBOX } from '@/modules/auth/testing/stubs/email-outbox.stub';
import {
  type QueryResultValue,
  ScriptedPrisma,
} from '@/modules/persistence/testing/query-fake-client';
import {
  securityJournalWrites,
  withFailingSecurityJournal,
} from '../../../../../test/support/security-journal';
import { PostgresPasswordResetTokenRepository } from './postgres-password-reset-token.repository';

/**
 * `ScriptedPrisma` records every statement with the transaction that issued it:
 * `0` for a statement on the client itself, then one number per transaction.
 * That is what makes "one durable step" checkable here — a mutation claimed to
 * ride one transaction is only in it while its statement carries the same
 * number. The database lane proves the locks and the engine's rollback; this
 * proves which statements make up each step.
 */

const input = {
  email: 'person@example.com',
  passwordHash: ARGON2ID_DUMMY_HASH,
  tokenId: 'prt_01J00000000000000000000000',
  tokenHash: 'a'.repeat(64),
  tokenExpiresAt: new Date('2026-09-20T00:00:00.000Z'),
  now: new Date('2026-09-19T00:00:00.000Z'),
};

const USER_ID = 'usr_01J00000000000000000000000';

function repositoryOver(
  script: ScriptedPrisma,
): PostgresPasswordResetTokenRepository {
  return new PostgresPasswordResetTokenRepository(
    script.client(),
    UNUSED_EMAIL_OUTBOX,
  );
}

function allArgs(script: ScriptedPrisma): string {
  return JSON.stringify(script.statements.map(({ args }) => args));
}

/** The Verification Token update whose predicate satisfies `matches`. */
function verificationUpdate(
  script: ScriptedPrisma,
  matches: (where: Record<string, unknown>) => boolean,
) {
  return script.statements.find(({ name, args }) => {
    if (name !== 'emailVerificationToken.updateMany' || !isRecord(args[0])) {
      return false;
    }
    const { where } = args[0];
    return isRecord(where) && matches(where);
  });
}

/** What the reset token's locking read returns, aliased to model field names. */
function resetToken(
  overrides: Partial<{
    id: string;
    userAccountId: string;
    expiresAt: Date;
    consumedAt: Date | null;
    status: string;
  }> = {},
) {
  return {
    id: 'prt_01J00000000000000000000000',
    userAccountId: USER_ID,
    expiresAt: new Date('2026-09-20T01:00:00.000Z'),
    consumedAt: null,
    status: 'active',
    ...overrides,
  };
}

/**
 * The statements a reset issues before it holds the token: the token's account,
 * then that account's lock (ADR-0025). The token read under the lock follows.
 */
function accountLocked(
  ...tokenReadAndAfter: QueryResultValue[]
): QueryResultValue[] {
  return [
    [{ user_account_id: USER_ID }],
    [{ status: 'active' }],
    ...tokenReadAndAfter,
  ];
}

describe('PostgresPasswordResetTokenRepository', () => {
  it('issues a reset token only for an active password identity and supersedes open tokens', async () => {
    const script = new ScriptedPrisma();
    script.inside = [
      [{ id: USER_ID, canonical_email: input.email, status: 'active' }],
    ];

    await expect(
      repositoryOver(script).issuePasswordResetToken({
        email: input.email,
        tokenId: 'prt_01J00000000000000000000000',
        tokenHash: input.tokenHash,
        tokenExpiresAt: input.tokenExpiresAt,
        now: input.now,
      }),
    ).resolves.toEqual({ email: input.email });

    expect(script.statements.map(({ name }) => name).slice(1)).toEqual([
      'passwordResetToken.updateMany',
      'passwordResetToken.create',
    ]);
    expect(JSON.stringify(script.statements[2]?.args)).toContain(
      input.tokenHash,
    );
  });

  it('atomically changes the password, consumes reset tokens, and revokes every refresh and web session', async () => {
    const script = new ScriptedPrisma();
    script.inside = accountLocked([resetToken()]);

    await expect(
      repositoryOver(script).consumePasswordReset({
        tokenHash: input.tokenHash,
        passwordHash: input.passwordHash,
        now: input.now,
      }),
    ).resolves.toEqual({
      kind: 'reset',
      userId: USER_ID,
    });

    expect(
      script.statements
        .map(({ name }) => name)
        .filter((name) => name.endsWith('.updateMany'))
        .sort(),
    ).toEqual(
      [
        'passwordResetToken.updateMany',
        'authIdentity.updateMany',
        'passwordResetToken.updateMany',
        'refreshToken.updateMany',
        'webSession.updateMany',
        'emailVerificationToken.updateMany',
        'emailVerificationToken.updateMany',
      ].sort(),
    );
    // Both revocations ride the ONE transaction that changed the password, so
    // a failure anywhere rolls them back together.
    expect(script.opened).toBe(1);
    expect(
      script.statements.every(({ transaction }) => transaction === 1),
    ).toBe(true);
    expect(
      script.statements.find(({ name }) => name === 'refreshToken.updateMany'),
    ).toMatchObject({
      transaction: 1,
      args: [
        {
          where: { userAccountId: USER_ID, revokedAt: null },
          data: { revokedAt: input.now },
        },
      ],
    });
    expect(
      script.statements.find(({ name }) => name === 'webSession.updateMany'),
    ).toMatchObject({
      transaction: 1,
      args: [
        {
          where: { userAccountId: USER_ID, revokedAt: null },
          data: { revokedAt: input.now },
        },
      ],
    });
    // The reset also closes every open Verification Token and burns the
    // unclaimed sign-in of a verified one (#437 TM-05).
    const verificationUpdates = script.statements.filter(
      ({ name }) => name === 'emailVerificationToken.updateMany',
    );
    expect(verificationUpdates).toHaveLength(2);
    expect(
      verificationUpdate(
        script,
        (where) => where['consumedAt'] === null && !('consumedReason' in where),
      ),
    ).toMatchObject({
      transaction: 1,
      args: [
        {
          where: { userAccountId: USER_ID, consumedAt: null },
          data: { consumedAt: input.now, consumedReason: 'superseded' },
        },
      ],
    });
    expect(
      verificationUpdate(
        script,
        (where) => where['consumedReason'] === 'verified',
      ),
    ).toMatchObject({
      transaction: 1,
      args: [
        {
          where: {
            userAccountId: USER_ID,
            consumedReason: 'verified',
            signedInAt: null,
            browserBindingHash: { not: null },
          },
          data: { signedInAt: input.now },
        },
      ],
    });
    expect(allArgs(script)).not.toContain('reset-token');
    expect(securityJournalWrites(script)).toEqual([
      expect.objectContaining({
        act: 'password.reset',
        organizationId: null,
        userAccountId: USER_ID,
        state: {},
      }),
    ]);
  });

  it('fails the reset when the journal insert fails', async () => {
    const script = new ScriptedPrisma();
    script.inside = accountLocked([resetToken()]);

    await expect(
      new PostgresPasswordResetTokenRepository(
        withFailingSecurityJournal(script),
        UNUSED_EMAIL_OUTBOX,
      ).consumePasswordReset({
        tokenHash: input.tokenHash,
        passwordHash: input.passwordHash,
        now: input.now,
      }),
    ).rejects.toThrow('journal unavailable');
  });

  it('takes no lock at all for a token that belongs to no account', async () => {
    const script = new ScriptedPrisma();
    script.inside = [[]];

    await expect(
      repositoryOver(script).consumePasswordReset({
        tokenHash: input.tokenHash,
        passwordHash: input.passwordHash,
        now: input.now,
      }),
    ).resolves.toEqual({ kind: 'invalid', reason: 'missing' });

    expect(script.statements.map(({ name }) => name)).not.toContain(
      'authIdentity.updateMany',
    );
  });

  it('answers a consumed token, not a server error, when the token was consumed after it was read', async () => {
    const script = new ScriptedPrisma();
    script.inside = accountLocked([resetToken()], { count: 0 });

    await expect(
      repositoryOver(script).consumePasswordReset({
        tokenHash: input.tokenHash,
        passwordHash: input.passwordHash,
        now: input.now,
      }),
    ).resolves.toEqual({ kind: 'invalid', reason: 'consumed' });
    // A lost race writes nothing: the password stays the winner's.
    expect(script.statements.map(({ name }) => name)).not.toContain(
      'authIdentity.updateMany',
    );
  });

  it('rejects a token expired at the post-lock database time', async () => {
    const script = new ScriptedPrisma();
    script.inside = accountLocked([
      resetToken({ expiresAt: new Date('2026-09-18T23:59:59.999Z') }),
    ]);

    await expect(
      repositoryOver(script).consumePasswordReset({
        tokenHash: input.tokenHash,
        passwordHash: input.passwordHash,
        now: input.now,
      }),
    ).resolves.toEqual({ kind: 'invalid', reason: 'expired' });
    expect(script.statements.map(({ name }) => name)).not.toContain(
      'authIdentity.updateMany',
    );
  });

  it('returns one invalid result for missing, expired, consumed, and inactive reset state', async () => {
    const cases = [
      { rows: [], reason: 'missing' as const },
      {
        rows: [resetToken({ expiresAt: new Date('2026-09-19T00:00:00.000Z') })],
        reason: 'expired' as const,
      },
      {
        rows: [resetToken({ consumedAt: input.now })],
        reason: 'consumed' as const,
      },
      {
        rows: [resetToken({ status: 'disabled' })],
        reason: 'inactive' as const,
      },
    ];

    for (const current of cases) {
      const script = new ScriptedPrisma();
      script.inside = accountLocked(current.rows);
      await expect(
        repositoryOver(script).consumePasswordReset({
          tokenHash: input.tokenHash,
          passwordHash: input.passwordHash,
          now: input.now,
        }),
      ).resolves.toEqual({ kind: 'invalid', reason: current.reason });
    }
  });

  it('checks reset-token state without performing password work', async () => {
    const script = new ScriptedPrisma();
    script.outside = [
      {
        id: 'prt_01J00000000000000000000000',
        userAccountId: USER_ID,
        expiresAt: new Date('2026-09-20T01:00:00.000Z'),
        consumedAt: null,
        userAccount: { status: 'active' },
      },
    ];

    await expect(
      repositoryOver(script).checkPasswordResetToken({
        tokenHash: input.tokenHash,
        now: input.now,
      }),
    ).resolves.toEqual({ kind: 'valid' });
    expect(script.statements).toHaveLength(1);
    expect(script.statements[0]).toMatchObject({
      name: 'passwordResetToken.findUnique',
      args: [{ where: { tokenHash: input.tokenHash } }],
    });
  });
});
