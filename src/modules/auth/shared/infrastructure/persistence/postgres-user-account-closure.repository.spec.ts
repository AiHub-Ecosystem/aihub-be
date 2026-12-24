import type {
  CloseUserAccountInput,
  ClosingAccountMembershipRelease,
  ReleaseClosingAccountMemberships,
} from '@/modules/auth/shared/application/user-account-closure.port';
import { ScriptedPrisma } from '@/modules/persistence/testing/query-fake-client';
import {
  securityJournalWrites,
  withFailingSecurityJournal,
} from '../../../../../../test/support/security-journal';
import type { AuthTransactionClient } from './auth-prisma';
import { PostgresUserAccountClosureRepository } from './postgres-user-account-closure.repository';

const ACTOR_ID = 'usr_actor_01';
const TARGET_ID = 'usr_target_01';
const NOW = new Date('2026-11-30T12:00:00.000Z');

const INPUT: CloseUserAccountInput = {
  user: 'target_user',
  actorUsername: 'operator_alice',
  reason: 'subject_request',
  requestId: 'req_close_01',
  occurredAt: NOW,
  dryRun: false,
};

function releasing(result: ClosingAccountMembershipRelease): {
  readonly release: ReleaseClosingAccountMemberships<AuthTransactionClient>;
  readonly calls: unknown[];
} {
  const calls: unknown[] = [];
  return {
    calls,
    release: async (_transaction, input) => {
      calls.push(input);
      return result;
    },
  };
}

function target(status: string): Record<string, string>[] {
  return [{ id: TARGET_ID, username: 'target_user', status }];
}

describe('PostgresUserAccountClosureRepository', () => {
  it('closes the account, ends every session, releases its memberships, and records why, in one transaction', async () => {
    const script = new ScriptedPrisma();
    script.inside = [
      [{ id: ACTOR_ID }],
      target('disabled'),
      { id: TARGET_ID }, // userAccount.update
      { count: 2 }, // refreshToken.updateMany
      { count: 1 }, // webSession.updateMany
      { count: 0 }, // emailVerificationToken.updateMany
      { count: 1 }, // passwordResetToken.updateMany
      { count: 3 }, // unused Verification Sign-ins
      { id: 'uasa_1' }, // userAccountStatusAudit.create
    ];
    const memberships = releasing({
      kind: 'released',
      disabledMemberships: 2,
    });
    const repository = new PostgresUserAccountClosureRepository(
      script.client(),
      memberships.release,
    );

    const result = await repository.closeUserAccount(INPUT);

    expect(result).toEqual({
      kind: 'closed',
      userId: TARGET_ID,
      username: 'target_user',
      revokedSessions: {
        refreshTokens: 2,
        webSessions: 1,
        verificationTokens: 0,
        passwordResetTokens: 1,
        verificationSignIns: 3,
      },
      disabledMemberships: 2,
    });
    expect(memberships.calls).toEqual([
      {
        userAccountId: TARGET_ID,
        actorUserAccountId: ACTOR_ID,
        actorSource: 'self_declared_operator',
        requestId: 'req_close_01',
        occurredAt: NOW,
      },
    ]);
    expect(script.opened).toBe(1);
    const update = script.statements.find(
      (s) => s.name === 'userAccount.update',
    );
    expect(update?.args[0]).toMatchObject({
      where: { id: TARGET_ID },
      data: { status: 'closed' },
    });
    const audit = script.statements.find(
      (s) => s.name === 'userAccountStatusAudit.create',
    );
    expect(audit?.args[0]).toMatchObject({
      data: {
        userAccountId: TARGET_ID,
        actorUserAccountId: ACTOR_ID,
        actorSource: 'self_declared_operator',
        action: 'user_account.closed',
        reason: 'subject_request',
        fromStatus: 'disabled',
        toStatus: 'closed',
        requestId: 'req_close_01',
      },
    });
    expect(securityJournalWrites(script)).toEqual([
      expect.objectContaining({
        act: 'user.closed',
        organizationId: null,
        userAccountId: TARGET_ID,
        state: { reason: 'subject_request' },
      }),
    ]);
  });

  it('refuses while the account alone owns an Organization, and changes nothing', async () => {
    const script = new ScriptedPrisma();
    script.inside = [[{ id: ACTOR_ID }], target('active')];
    const organizations = [{ id: 'org_alone', name: 'Alone Ltd' }];
    const repository = new PostgresUserAccountClosureRepository(
      script.client(),
      releasing({ kind: 'sole_owner', organizations }).release,
    );

    const result = await repository.closeUserAccount(INPUT);

    expect(result).toEqual({
      kind: 'sole_owner',
      userId: TARGET_ID,
      username: 'target_user',
      organizations,
    });
    expect(script.statements.map((s) => s.name)).not.toContain(
      'userAccount.update',
    );
  });

  it('reports an already closed account as unchanged without releasing anything', async () => {
    const script = new ScriptedPrisma();
    script.inside = [[{ id: ACTOR_ID }], target('closed')];
    const memberships = releasing({
      kind: 'released',
      disabledMemberships: 0,
    });
    const repository = new PostgresUserAccountClosureRepository(
      script.client(),
      memberships.release,
    );

    const result = await repository.closeUserAccount(INPUT);

    expect(result).toEqual({
      kind: 'unchanged',
      userId: TARGET_ID,
      username: 'target_user',
    });
    expect(memberships.calls).toHaveLength(0);
    expect(script.statements).toHaveLength(2);
  });

  it('refuses an operator closing their own account', async () => {
    const script = new ScriptedPrisma();
    script.inside = [
      [{ id: TARGET_ID }],
      [{ id: TARGET_ID, username: 'operator_alice', status: 'active' }],
    ];
    const repository = new PostgresUserAccountClosureRepository(
      script.client(),
      releasing({ kind: 'released', disabledMemberships: 0 }).release,
    );

    const result = await repository.closeUserAccount({
      ...INPUT,
      user: 'operator_alice',
    });

    expect(result).toEqual({ kind: 'actor_is_target' });
    expect(script.statements).toHaveLength(2);
  });

  it('refuses an unknown actor or account', async () => {
    const noActor = new ScriptedPrisma();
    noActor.inside = [[]];
    await expect(
      new PostgresUserAccountClosureRepository(
        noActor.client(),
        releasing({ kind: 'released', disabledMemberships: 0 }).release,
      ).closeUserAccount(INPUT),
    ).resolves.toEqual({ kind: 'actor_invalid' });

    const noTarget = new ScriptedPrisma();
    noTarget.inside = [[{ id: ACTOR_ID }], []];
    await expect(
      new PostgresUserAccountClosureRepository(
        noTarget.client(),
        releasing({ kind: 'released', disabledMemberships: 0 }).release,
      ).closeUserAccount(INPUT),
    ).resolves.toEqual({ kind: 'user_not_found' });
  });

  it('previews a closure as would_close and rolls the transaction back', async () => {
    const script = new ScriptedPrisma();
    script.inside = [
      [{ id: ACTOR_ID }],
      target('active'),
      { id: TARGET_ID },
      { count: 1 },
      { count: 0 },
      { count: 0 },
      { count: 0 },
      { count: 0 },
      { id: 'uasa_1' },
    ];
    const repository = new PostgresUserAccountClosureRepository(
      script.client(),
      releasing({ kind: 'released', disabledMemberships: 1 }).release,
    );

    const result = await repository.closeUserAccount({
      ...INPUT,
      dryRun: true,
    });

    expect(result).toEqual({
      kind: 'would_close',
      userId: TARGET_ID,
      username: 'target_user',
      revokedSessions: {
        refreshTokens: 1,
        webSessions: 0,
        verificationTokens: 0,
        passwordResetTokens: 0,
        verificationSignIns: 0,
      },
      disabledMemberships: 1,
    });
  });

  it('fails closure when the journal insert fails', async () => {
    const script = new ScriptedPrisma();
    script.inside = [
      [{ id: ACTOR_ID }],
      target('disabled'),
      { id: TARGET_ID },
      { count: 0 },
      { count: 0 },
      { count: 0 },
      { count: 0 },
      { count: 0 },
      { id: 'uasa_1' },
    ];
    const repository = new PostgresUserAccountClosureRepository(
      withFailingSecurityJournal(script),
      releasing({ kind: 'released', disabledMemberships: 1 }).release,
    );

    await expect(repository.closeUserAccount(INPUT)).rejects.toThrow(
      'journal unavailable',
    );
  });
});
