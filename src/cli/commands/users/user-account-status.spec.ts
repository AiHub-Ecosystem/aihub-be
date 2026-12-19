import type { EmailOutboxPort } from '@/modules/auth/email-delivery/application/ports/email-outbox.port';
import type {
  DisableUserAccountInput,
  DisableUserAccountResult,
  InvalidateAllOneTimeTokensInput,
  InvalidateAllOneTimeTokensResult,
  ReopenVerificationInput,
  ReopenVerificationResult,
  RestoreUserAccountInput,
  RestoreUserAccountResult,
  RevokeAllRefreshSessionsInput,
  RevokeAllRefreshSessionsResult,
  UnprovenActiveAccountsResult,
  UserAccountStatusPort,
} from '@/modules/auth/shared/application/user-account-status.port';
import { UNUSED_EMAIL_OUTBOX } from '@/modules/auth/testing/stubs/email-outbox.stub';
import {
  runDisableUserAccountCommand,
  runInvalidateAllOneTimeTokensCommand,
  runReopenVerificationCommand,
  runRestoreUserAccountCommand,
  runRevokeAllRefreshSessionsCommand,
  runVerificationReportCommand,
} from './user-account-status';

class UserAccountStatusFake implements UserAccountStatusPort {
  disableCalls: DisableUserAccountInput[] = [];
  restoreCalls: RestoreUserAccountInput[] = [];
  reopenCalls: ReopenVerificationInput[] = [];
  revokeAllCalls: RevokeAllRefreshSessionsInput[] = [];
  invalidateAllCalls: InvalidateAllOneTimeTokensInput[] = [];
  closed = false;

  constructor(
    private readonly disableResult: DisableUserAccountResult = {
      kind: 'disabled',
      userId: 'usr_target',
      username: 'targetuser',
      revokedSessions: {
        refreshTokens: 2,
        webSessions: 1,
        verificationTokens: 1,
        passwordResetTokens: 1,
        verificationSignIns: 3,
      },
    },
    private readonly restoreResult: RestoreUserAccountResult = {
      kind: 'restored',
      userId: 'usr_target',
      username: 'targetuser',
      verificationSignIns: 2,
    },
    private readonly revokeAllResult: RevokeAllRefreshSessionsResult = {
      kind: 'revoked',
      revokedCount: 15,
      webSessionCount: 4,
    },
    private readonly invalidateAllResult: InvalidateAllOneTimeTokensResult = {
      kind: 'invalidated',
      passwordResetTokens: 3,
      verificationTokens: 5,
      invitations: 2,
    },
    private readonly reopenResult: ReopenVerificationResult = {
      kind: 'reopened',
      userId: 'usr_target',
      username: 'targetuser',
    },
  ) {}

  async disableUserAccount(
    input: DisableUserAccountInput,
  ): Promise<DisableUserAccountResult> {
    this.disableCalls.push(input);
    return this.disableResult;
  }

  async restoreUserAccount(
    input: RestoreUserAccountInput,
  ): Promise<RestoreUserAccountResult> {
    this.restoreCalls.push(input);
    return this.restoreResult;
  }

  async reopenVerification(
    input: ReopenVerificationInput,
    _emailOutbox: EmailOutboxPort,
  ): Promise<ReopenVerificationResult> {
    this.reopenCalls.push(input);
    return this.reopenResult;
  }

  async listUnprovenActiveAccounts(): Promise<UnprovenActiveAccountsResult> {
    return { kind: 'listed', accounts: [] };
  }

  async revokeAllRefreshSessions(
    input: RevokeAllRefreshSessionsInput,
  ): Promise<RevokeAllRefreshSessionsResult> {
    this.revokeAllCalls.push(input);
    return this.revokeAllResult;
  }

  async invalidateAllOneTimeTokens(
    input: InvalidateAllOneTimeTokensInput,
  ): Promise<InvalidateAllOneTimeTokensResult> {
    this.invalidateAllCalls.push(input);
    return this.invalidateAllResult;
  }

  async close(): Promise<void> {
    this.closed = true;
  }
}

describe('runDisableUserAccountCommand', () => {
  it('disables user account, emits revoked counts and request ID, and closes repository', async () => {
    const repository = new UserAccountStatusFake();
    const lines: string[] = [];
    const outcome = await runDisableUserAccountCommand({
      databaseUrl: 'postgres://unused',
      user: 'targetuser',
      actorUsername: 'operator_alice',
      repository,
      emit: (l) => lines.push(l),
      now: () => new Date('2026-11-08T10:00:00.000Z'),
    });

    expect(outcome).toBe('disabled');
    expect(repository.disableCalls).toHaveLength(1);
    expect(repository.disableCalls[0]?.user).toBe('targetuser');
    expect(repository.disableCalls[0]?.actorUsername).toBe('operator_alice');
    expect(repository.closed).toBe(true);
    expect(lines[0]).toMatch(
      /Disabled User Account targetuser \(usr_target\) and revoked 2 refresh sessions, 1 web sessions, 1 verification tokens, 1 password reset tokens, and 3 verification sign-ins; recorded as req_/,
    );
  });

  it('handles user_not_found', async () => {
    const repository = new UserAccountStatusFake({ kind: 'user_not_found' });
    const lines: string[] = [];
    const outcome = await runDisableUserAccountCommand({
      databaseUrl: 'postgres://unused',
      user: 'unknown_user',
      actorUsername: 'operator_alice',
      repository,
      emit: (l) => lines.push(l),
    });

    expect(outcome).toBe('user_not_found');
    expect(lines[0]).toBe('User Account unknown_user was not found.');
    expect(repository.closed).toBe(true);
  });

  it('handles actor_invalid', async () => {
    const repository = new UserAccountStatusFake({ kind: 'actor_invalid' });
    const lines: string[] = [];
    const outcome = await runDisableUserAccountCommand({
      databaseUrl: 'postgres://unused',
      user: 'targetuser',
      actorUsername: 'bad_operator',
      repository,
      emit: (l) => lines.push(l),
    });

    expect(outcome).toBe('actor_invalid');
    expect(lines[0]).toBe('bad_operator is not an active AIHUB User Account.');
    expect(repository.closed).toBe(true);
  });

  it('handles unchanged when already disabled', async () => {
    const repository = new UserAccountStatusFake({
      kind: 'unchanged',
      userId: 'usr_target',
      username: 'targetuser',
    });
    const lines: string[] = [];
    const outcome = await runDisableUserAccountCommand({
      databaseUrl: 'postgres://unused',
      user: 'targetuser',
      actorUsername: 'operator_alice',
      repository,
      emit: (l) => lines.push(l),
    });

    expect(outcome).toBe('unchanged');
    expect(lines[0]).toBe(
      'User Account targetuser (usr_target) is already disabled; nothing was recorded.',
    );
  });
});

describe('runRestoreUserAccountCommand', () => {
  it('restores user account to active, reports request ID, and closes repository', async () => {
    const repository = new UserAccountStatusFake();
    const lines: string[] = [];
    const outcome = await runRestoreUserAccountCommand({
      databaseUrl: 'postgres://unused',
      user: 'targetuser',
      actorUsername: 'operator_alice',
      repository,
      emit: (l) => lines.push(l),
    });

    expect(outcome).toBe('restored');
    expect(repository.restoreCalls).toHaveLength(1);
    expect(repository.closed).toBe(true);
    expect(lines[0]).toMatch(
      /Restored User Account targetuser \(usr_target\) to active without restoring revoked sessions, and cancelled 2 verification sign-ins; recorded as req_/,
    );
  });

  it('handles user_not_found', async () => {
    const repository = new UserAccountStatusFake(undefined, {
      kind: 'user_not_found',
    });
    const lines: string[] = [];
    const outcome = await runRestoreUserAccountCommand({
      databaseUrl: 'postgres://unused',
      user: 'unknown_user',
      actorUsername: 'operator_alice',
      repository,
      emit: (l) => lines.push(l),
    });

    expect(outcome).toBe('user_not_found');
    expect(lines[0]).toBe('User Account unknown_user was not found.');
  });

  it('handles unchanged when already active', async () => {
    const repository = new UserAccountStatusFake(undefined, {
      kind: 'unchanged',
      userId: 'usr_target',
      username: 'targetuser',
    });
    const lines: string[] = [];
    const outcome = await runRestoreUserAccountCommand({
      databaseUrl: 'postgres://unused',
      user: 'targetuser',
      actorUsername: 'operator_alice',
      repository,
      emit: (l) => lines.push(l),
    });

    expect(outcome).toBe('unchanged');
    expect(lines[0]).toBe(
      'User Account targetuser (usr_target) is already active; nothing was recorded.',
    );
  });
});

describe('closed and unverified accounts', () => {
  it('refuses to disable a closed account', async () => {
    const lines: string[] = [];
    const outcome = await runDisableUserAccountCommand({
      databaseUrl: 'postgres://unused',
      user: 'targetuser',
      actorUsername: 'operator_alice',
      repository: new UserAccountStatusFake({
        kind: 'account_closed',
        userId: 'usr_target',
        username: 'targetuser',
      }),
      emit: (l) => lines.push(l),
    });

    expect(outcome).toBe('account_closed');
    expect(lines[0]).toBe(
      'User Account targetuser (usr_target) is closed and cannot be disabled; nothing was recorded.',
    );
  });

  it('refuses to restore an account that is not disabled', async () => {
    const lines: string[] = [];
    const outcome = await runRestoreUserAccountCommand({
      databaseUrl: 'postgres://unused',
      user: 'targetuser',
      actorUsername: 'operator_alice',
      repository: new UserAccountStatusFake(undefined, {
        kind: 'not_disabled',
        userId: 'usr_target',
        username: 'targetuser',
        status: 'pending_verification',
      }),
      emit: (l) => lines.push(l),
    });

    expect(outcome).toBe('not_disabled');
    expect(lines[0]).toBe(
      'User Account targetuser (usr_target) is pending_verification, not disabled, and cannot be restored; nothing was recorded.',
    );
  });

  it('refuses to restore a disabled account with no Email Verification Proof', async () => {
    const lines: string[] = [];
    const outcome = await runRestoreUserAccountCommand({
      databaseUrl: 'postgres://unused',
      user: 'targetuser',
      actorUsername: 'operator_alice',
      repository: new UserAccountStatusFake(undefined, {
        kind: 'unverified',
        userId: 'usr_target',
        username: 'targetuser',
      }),
      emit: (l) => lines.push(l),
    });

    expect(outcome).toBe('unverified');
    expect(lines[0]).toBe(
      'User Account targetuser (usr_target) has no Email Verification Proof and cannot be restored to active; nothing was recorded. Run user:resend-verification.',
    );
  });
});

describe('runReopenVerificationCommand', () => {
  const issued = {
    id: 'evt_01J00000000000000000000001',
    raw: 'opaque-verification-token',
    hash: 'a'.repeat(64),
    expiresAt: new Date('2026-11-09T12:00:00.000Z'),
  };
  const input = {
    databaseUrl: 'postgres://unused',
    user: 'targetuser',
    actorUsername: 'operator_alice',
    issueToken: () => issued,
  };

  it('reopens verification and reports the request ID', async () => {
    const repository = new UserAccountStatusFake();
    const lines: string[] = [];
    const outcome = await runReopenVerificationCommand({
      ...input,
      repository,
      emailOutbox: UNUSED_EMAIL_OUTBOX,
      emit: (l) => lines.push(l),
    });

    expect(outcome).toBe('reopened');
    expect(repository.reopenCalls).toHaveLength(1);
    expect(repository.reopenCalls[0]).toMatchObject({
      token: {
        id: issued.id,
        hash: issued.hash,
        raw: issued.raw,
        expiresAt: issued.expiresAt,
      },
    });
    expect(repository.closed).toBe(true);
    expect(lines[0]).toMatch(
      /Reopened verification for User Account targetuser \(usr_target\): it is pending_verification again and a new verification email was queued; recorded as req_/,
    );
  });

  it('carries the verification-password requirement into the token', async () => {
    const repository = new UserAccountStatusFake();
    await runReopenVerificationCommand({
      ...input,
      repository,
      emailOutbox: UNUSED_EMAIL_OUTBOX,
      requiresPassword: true,
      emit: () => undefined,
    });

    expect(repository.reopenCalls[0]?.requiresPassword).toBe(true);
  });

  it('refuses an account that already holds proof', async () => {
    const repository = new UserAccountStatusFake(
      undefined,
      undefined,
      undefined,
      undefined,
      {
        kind: 'already_verified',
        userId: 'usr_target',
        username: 'targetuser',
      },
    );
    const lines: string[] = [];
    const outcome = await runReopenVerificationCommand({
      ...input,
      repository,
      emailOutbox: UNUSED_EMAIL_OUTBOX,
      emit: (l) => lines.push(l),
    });

    expect(outcome).toBe('already_verified');
    expect(lines[0]).toBe(
      'User Account targetuser (usr_target) already holds Email Verification Proof; use user:restore. Nothing was recorded.',
    );
  });

  it('refuses any other status', async () => {
    const repository = new UserAccountStatusFake(
      undefined,
      undefined,
      undefined,
      undefined,
      {
        kind: 'not_disabled',
        userId: 'usr_target',
        username: 'targetuser',
        status: 'closed',
      },
    );
    const lines: string[] = [];
    const outcome = await runReopenVerificationCommand({
      ...input,
      repository,
      emailOutbox: UNUSED_EMAIL_OUTBOX,
      emit: (l) => lines.push(l),
    });

    expect(outcome).toBe('not_disabled');
    expect(lines[0]).toBe(
      'User Account targetuser (usr_target) is closed, not disabled, and cannot be reopened for verification; nothing was recorded.',
    );
  });
});

describe('runVerificationReportCommand', () => {
  it('lists active accounts without proof and closes the repository', async () => {
    const repository = new UserAccountStatusFake();
    repository.listUnprovenActiveAccounts = async () => ({
      kind: 'listed',
      accounts: [
        { userId: 'usr_a', username: 'alice' },
        { userId: 'usr_b', username: 'bob' },
      ],
    });
    const lines: string[] = [];
    const outcome = await runVerificationReportCommand({
      databaseUrl: 'postgres://unused',
      actorUsername: 'operator_alice',
      repository,
      emit: (l) => lines.push(l),
    });

    expect(outcome).toBe('listed');
    expect(lines).toEqual([
      '2 active User Accounts hold no Email Verification Proof:',
      'usr_a alice',
      'usr_b bob',
    ]);
    expect(repository.closed).toBe(true);
  });

  it('says so when none are found', async () => {
    const repository = new UserAccountStatusFake();
    repository.listUnprovenActiveAccounts = async () => ({
      kind: 'listed',
      accounts: [],
    });
    const lines: string[] = [];
    await runVerificationReportCommand({
      databaseUrl: 'postgres://unused',
      actorUsername: 'operator_alice',
      repository,
      emit: (l) => lines.push(l),
    });

    expect(lines).toEqual([
      'No active User Account is missing Email Verification Proof.',
    ]);
  });
});

describe('runRevokeAllRefreshSessionsCommand', () => {
  it('revokes all refresh sessions across all accounts', async () => {
    const repository = new UserAccountStatusFake();
    const lines: string[] = [];
    const outcome = await runRevokeAllRefreshSessionsCommand({
      databaseUrl: 'postgres://unused',
      actorUsername: 'operator_alice',
      repository,
      emit: (l) => lines.push(l),
    });

    expect(outcome).toBe('revoked');
    expect(repository.revokeAllCalls).toHaveLength(1);
    expect(repository.closed).toBe(true);
    expect(lines[0]).toMatch(
      /Revoked 15 refresh sessions and 4 web sessions across all accounts; recorded as req_/,
    );
  });

  it('handles actor_invalid', async () => {
    const repository = new UserAccountStatusFake(undefined, undefined, {
      kind: 'actor_invalid',
    });
    const lines: string[] = [];
    const outcome = await runRevokeAllRefreshSessionsCommand({
      databaseUrl: 'postgres://unused',
      actorUsername: 'bad_operator',
      repository,
      emit: (l) => lines.push(l),
    });

    expect(outcome).toBe('actor_invalid');
    expect(lines[0]).toBe('bad_operator is not an active AIHUB User Account.');
  });

  it.each([
    ['lock_timeout', '55P03', 'canceling statement due to lock timeout'],
    [
      'statement_timeout',
      '57014',
      'canceling statement due to statement timeout',
    ],
  ])(
    'fails explicitly on %s without claiming any revocation',
    async (kind, code, message) => {
      const repository = new UserAccountStatusFake();
      repository.revokeAllRefreshSessions = async () => {
        throw new Error('Auth transaction failed', {
          cause: Object.assign(new Error(message), { code }),
        });
      };
      const lines: string[] = [];

      await expect(
        runRevokeAllRefreshSessionsCommand({
          databaseUrl: 'postgres://unused',
          actorUsername: 'operator_alice',
          repository,
          emit: (l) => lines.push(l),
        }),
      ).rejects.toThrow(
        `No refresh session was revoked and nothing was recorded: the database ${kind} ended the command before it committed. Rerun session:revoke-all-refresh.`,
      );
      expect(lines).toEqual([]);
      expect(repository.closed).toBe(true);
    },
  );

  it('passes any other failure through unchanged', async () => {
    const repository = new UserAccountStatusFake();
    const failure = new Error('connection refused');
    repository.revokeAllRefreshSessions = async () => {
      throw failure;
    };

    await expect(
      runRevokeAllRefreshSessionsCommand({
        databaseUrl: 'postgres://unused',
        actorUsername: 'operator_alice',
        repository,
        emit: () => undefined,
      }),
    ).rejects.toBe(failure);
  });
});

describe('runInvalidateAllOneTimeTokensCommand', () => {
  it('invalidates all outstanding one-time tokens across accounts', async () => {
    const repository = new UserAccountStatusFake();
    const lines: string[] = [];
    const outcome = await runInvalidateAllOneTimeTokensCommand({
      databaseUrl: 'postgres://unused',
      actorUsername: 'operator_alice',
      repository,
      emit: (l) => lines.push(l),
    });

    expect(outcome).toBe('invalidated');
    expect(repository.invalidateAllCalls).toHaveLength(1);
    expect(repository.closed).toBe(true);
    expect(lines[0]).toMatch(
      /Invalidated 3 password reset tokens, 5 verification tokens, and 2 invitations; recorded as req_/,
    );
  });

  it('handles actor_invalid', async () => {
    const repository = new UserAccountStatusFake(
      undefined,
      undefined,
      undefined,
      {
        kind: 'actor_invalid',
      },
    );
    const lines: string[] = [];
    const outcome = await runInvalidateAllOneTimeTokensCommand({
      databaseUrl: 'postgres://unused',
      actorUsername: 'bad_operator',
      repository,
      emit: (l) => lines.push(l),
    });

    expect(outcome).toBe('actor_invalid');
    expect(lines[0]).toBe('bad_operator is not an active AIHUB User Account.');
  });
});
