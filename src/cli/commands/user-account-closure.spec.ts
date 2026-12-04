import type {
  CloseUserAccountInput,
  CloseUserAccountResult,
} from '@/modules/auth/shared/application/user-account-closure.port';
import type {
  ErasureStoreStatus,
  UserAccountErasureResult,
} from '@/modules/auth/shared/application/user-account-erasure.port';
import { runCloseUserAccountCommand } from './user-account-closure';

const NOW = new Date('2026-11-30T12:00:00.000Z');

function storeResults(emailStatus: ErasureStoreStatus) {
  return {
    avatar: 'already absent',
    user_mfa_factors: 'already absent',
    user_mfa_recovery_codes: 'already absent',
    refresh_tokens: 'already absent',
    web_sessions: 'already absent',
    email_verification_tokens: 'already absent',
    password_reset_tokens: 'already absent',
    email_delivery_requests: emailStatus,
    organization_audit_labels: 'already absent',
    organization_invitations: 'already absent',
    auth_identities: 'erased',
    user_accounts: 'erased',
  } as const;
}

function closing(result: CloseUserAccountResult) {
  const calls: CloseUserAccountInput[] = [];
  const repository = {
    closed: false,
    async closeUserAccount(
      input: CloseUserAccountInput,
    ): Promise<CloseUserAccountResult> {
      calls.push(input);
      return result;
    },
    async close(): Promise<void> {
      repository.closed = true;
    },
  };
  return { repository, calls };
}

async function run(
  result: CloseUserAccountResult,
  dryRun = false,
  erasure: UserAccountErasureResult | Error = {
    kind: 'erased',
    stores: storeResults('already absent'),
  },
) {
  const { repository, calls } = closing(result);
  const lines: string[] = [];
  const erasedIds: string[] = [];
  const outcome = await runCloseUserAccountCommand({
    databaseUrl: 'postgres://unused',
    user: 'targetuser',
    actorUsername: 'operator_alice',
    reason: 'subject_request',
    dryRun,
    repository,
    erasureRepository: {
      async erase(userAccountId) {
        erasedIds.push(userAccountId);
        if (erasure instanceof Error) throw erasure;
        return erasure;
      },
      async close() {},
    },
    emit: (line) => lines.push(line),
    now: () => NOW,
  });
  return { outcome, lines, calls, repository, erasedIds };
}

const CLOSED = {
  userId: 'usr_target',
  username: 'targetuser',
  revokedSessions: {
    refreshTokens: 2,
    webSessions: 1,
    verificationTokens: 0,
    passwordResetTokens: 1,
    verificationSignIns: 4,
  },
  disabledMemberships: 3,
};

describe('runCloseUserAccountCommand', () => {
  it('closes the account with the given reason and reports what ended', async () => {
    const { outcome, lines, calls, repository, erasedIds } = await run({
      kind: 'closed',
      ...CLOSED,
    });

    expect(outcome).toBe('closed');
    expect(calls).toEqual([
      expect.objectContaining({
        user: 'targetuser',
        actorUsername: 'operator_alice',
        reason: 'subject_request',
        dryRun: false,
        occurredAt: NOW,
      }),
    ]);
    expect(repository.closed).toBe(true);
    expect(erasedIds).toEqual(['usr_target']);
    expect(lines).toContain('auth_identities: erased');
    expect(lines[0]).toMatch(
      /^Closed User Account targetuser \(usr_target\): revoked 2 refresh sessions, 1 web sessions, 0 verification tokens, 1 password reset tokens, and 4 verification sign-ins, and disabled 3 memberships; recorded as req_/,
    );
  });

  it('reports a dry run as a preview that changed nothing', async () => {
    const { outcome, lines, calls, erasedIds } = await run(
      { kind: 'would_close', ...CLOSED },
      true,
    );

    expect(outcome).toBe('would_close');
    expect(calls[0]?.dryRun).toBe(true);
    expect(erasedIds).toEqual([]);
    expect(lines[0]).toBe(
      'Dry run: would close User Account targetuser (usr_target), revoking 2 refresh sessions, 1 web sessions, 0 verification tokens, 1 password reset tokens, and 4 verification sign-ins, and disabling 3 memberships; nothing was changed.',
    );
  });

  it('returns an incomplete outcome and the account ID when erasure must finish later', async () => {
    const { outcome, lines } = await run({ kind: 'closed', ...CLOSED }, false, {
      kind: 'incomplete',
      stores: storeResults('in progress'),
    });
    expect(outcome).toBe('erasure_incomplete');
    expect(lines).toContain('Account erasure for usr_target:');
    expect(lines).toContain('email_delivery_requests: in progress');
  });

  it('reports an incomplete erasure with the closed account ID after a connection exception', async () => {
    const { outcome, lines } = await run(
      { kind: 'closed', ...CLOSED },
      false,
      new Error('database unavailable'),
    );
    expect(outcome).toBe('erasure_incomplete');
    expect(lines).toContain(
      'Account erasure for usr_target could not be confirmed.',
    );
  });

  it('names every Organization the account alone owns', async () => {
    const { outcome, lines } = await run({
      kind: 'sole_owner',
      userId: 'usr_target',
      username: 'targetuser',
      organizations: [
        { id: 'org_a', name: 'Alpha' },
        { id: 'org_b', name: 'Beta' },
      ],
    });

    expect(outcome).toBe('sole_owner');
    expect(lines[0]).toBe(
      'User Account targetuser (usr_target) is the only owner of Alpha (org_a), Beta (org_b); transfer ownership first. Nothing was changed.',
    );
  });

  it('reports an already closed account, a self-closure, and unknown names', async () => {
    await expect(
      run({ kind: 'unchanged', userId: 'usr_target', username: 'targetuser' }),
    ).resolves.toMatchObject({
      outcome: 'unchanged',
      lines: [
        'User Account targetuser (usr_target) is already closed; nothing was recorded.',
      ],
    });
    await expect(run({ kind: 'actor_is_target' })).resolves.toMatchObject({
      outcome: 'actor_is_target',
      lines: [
        'An operator cannot close their own User Account; nothing was changed.',
      ],
    });
    await expect(run({ kind: 'user_not_found' })).resolves.toMatchObject({
      outcome: 'user_not_found',
      lines: ['User Account targetuser was not found.'],
    });
    await expect(run({ kind: 'actor_invalid' })).resolves.toMatchObject({
      outcome: 'actor_invalid',
      lines: ['operator_alice is not an active AIHUB User Account.'],
    });
  });
});
