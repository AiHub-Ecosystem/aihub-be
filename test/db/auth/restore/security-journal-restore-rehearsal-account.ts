import { createHash, randomBytes } from 'node:crypto';
import { ulid } from 'ulid';

import { AppError } from '@/common/errors/app-error';
import { prefixedIdGenerator } from '@/common/ids/prefixed-id';
import { PostgresUserAccountRepository } from '@/modules/auth/accounts/infrastructure/postgres-user-account.repository';
import { Argon2PasswordHasher } from '@/modules/auth/local-credentials/infrastructure/argon2-password.hasher';
import { PostgresPasswordChangeRepository } from '@/modules/auth/local-credentials/infrastructure/postgres-password-change.repository';
import { authenticateCredentials } from '@/modules/auth/local-credentials/public/credential-check';
import { AuthMfaService } from '@/modules/auth/mfa/application/auth-mfa.service';
import { hashMfaRecoveryCode } from '@/modules/auth/mfa/application/mfa-policy';
import { AuthMfaCipher } from '@/modules/auth/mfa/infrastructure/auth-mfa-secret.cipher';
import { PostgresAuthMfaRepository } from '@/modules/auth/mfa/infrastructure/postgres-auth-mfa.repository';
import { PostgresPasswordResetTokenRepository } from '@/modules/auth/password-reset/infrastructure/postgres-password-reset-token.repository';
import type { AuthRateLimiterPort } from '@/modules/auth/rate-limit/application/auth-rate-limiter.port';
import { authorizeMfaSession } from '@/modules/auth/shared/infrastructure/auth-mfa-session.guard';
import { PostgresUserAccountStatusRepository } from '@/modules/auth/shared/infrastructure/persistence/postgres-user-account-status.repository';
import { UNUSED_EMAIL_OUTBOX } from '@/modules/auth/testing/stubs/email-outbox.stub';
import { PostgresWebSessionRepository } from '@/modules/auth/web-sessions/infrastructure/postgres-web-session.repository';
import { invalidateAllInvitations } from '@/modules/identity/invitations/infrastructure/postgres-invitation-credentials';
import { RFC_TOTP_SECRET } from '../../../support/auth/auth-mfa.service.spec-support';
import {
  type PostgresAuthClient,
  createPostgresAuthClient,
  withAuthDatabaseClock,
} from '../postgres-auth.client';

import type {
  LiveContext,
  RehearsalGroup,
  RestoredContext,
} from './security-journal-restore-rehearsal.fixture';

const NOW = new Date('2026-12-20T09:10:00.000Z');
const MFA_NOW = new Date(59_000);
const OLD_PASSWORD = 'rehearsal-correct-password';
const TOTP_CODE = '287082';
const RECOVERY_CODE = 'rehearsal-used-recovery-code';
const OTHER_RECOVERY_CODE = 'rehearsal-other-recovery-code';
const cipher = new AuthMfaCipher({
  currentKeyId: 'rehearsal',
  keys: { rehearsal: Buffer.alloc(32, 0x31).toString('base64') },
});

interface AccountCase {
  readonly id: string;
  readonly username: string;
  readonly email: string;
  readonly oldPassword: string;
  readonly oldPasswordHash: string;
  readonly resetTokenHash?: string;
  readonly factorId?: string;
  readonly webSessionId: string;
  readonly webSessionHash: string;
}

const state: {
  cases: Record<string, AccountCase>;
  entryIds: Record<string, string>;
} = {
  cases: {},
  entryIds: {},
};

const outbox = {
  ...UNUSED_EMAIL_OUTBOX,
  queue: async () => `edr_${ulid()}`,
};

const rateLimiter: AuthRateLimiterPort = {
  check: async () => ({ allowed: true, count: 0 }),
  consume: async () => ({ allowed: true }),
};

function mfaService(client: PostgresAuthClient): AuthMfaService {
  const users = new PostgresUserAccountRepository(client, outbox);
  return new AuthMfaService(
    new PostgresAuthMfaRepository(client, outbox),
    cipher,
    users,
    new Argon2PasswordHasher(),
    rateLimiter,
    prefixedIdGenerator('mfa_'),
    { now: () => MFA_NOW },
    { record: () => undefined },
  );
}

function randomHash(): string {
  return createHash('sha256').update(randomBytes(32)).digest('hex');
}

async function seedAccount(
  live: LiveContext,
  name: string,
  passwordHash: string,
  options: {
    readonly factor?: boolean;
    readonly recovery?: boolean;
    readonly reset?: boolean;
  },
): Promise<AccountCase> {
  const id = `usr_${ulid()}`;
  const username = `rh_${ulid().slice(-20).toLowerCase()}`;
  const email = `rh_${ulid().slice(-16).toLowerCase()}@example.test`;
  const webSessionId = `wbs_${ulid()}`;
  const webSessionHash = randomHash();
  const resetTokenHash = options.reset === true ? randomHash() : undefined;
  const factorId = options.factor === true ? `mfa_${ulid()}` : undefined;

  await live.database.pool.query(
    `INSERT INTO user_accounts (id, username, status, created_at, updated_at)
     VALUES ($1, $2, 'active', $3, $3)`,
    [id, username, NOW],
  );
  await live.database.pool.query(
    `INSERT INTO auth_identities
       (id, user_account_id, provider, canonical_email, password_hash, created_at, updated_at)
     VALUES ($1, $2, 'password', $3, $4, $5, $5)`,
    [`auth_${ulid()}`, id, email, passwordHash, NOW],
  );
  if (factorId !== undefined) {
    const sealed = cipher.encrypt(RFC_TOTP_SECRET, { userId: id, factorId });
    await live.database.pool.query(
      `INSERT INTO user_mfa_factors
         (factor_id, user_account_id, secret_key_id, secret_ciphertext, status,
          last_totp_step, recovery_codes_revision, created_at, updated_at)
       VALUES ($1, $2, $3, $4, 'enabled', NULL, 0, $5, $5)`,
      [factorId, id, sealed.keyId, sealed.ciphertext, NOW],
    );
  }
  if (options.recovery === true) {
    await live.database.pool.query(
      `INSERT INTO user_mfa_recovery_codes
         (user_account_id, code_hash, created_at, consumed_at)
       VALUES ($1, $2, $3, NULL), ($1, $4, $3, NULL)`,
      [
        id,
        hashMfaRecoveryCode(RECOVERY_CODE),
        NOW,
        hashMfaRecoveryCode(OTHER_RECOVERY_CODE),
      ],
    );
  }
  if (resetTokenHash !== undefined) {
    await live.database.pool.query(
      `INSERT INTO password_reset_tokens
         (id, user_account_id, token_hash, expires_at, created_at)
       VALUES ($1, $2, $3, $4, $5)`,
      [
        `prt_${ulid()}`,
        id,
        resetTokenHash,
        new Date(NOW.getTime() + 86_400_000),
        NOW,
      ],
    );
  }

  // Admission reads the database clock; hold it at the instant TOTP step 0 is valid.
  const client = withAuthDatabaseClock(
    createPostgresAuthClient(live.database.connectionString),
    () => MFA_NOW,
  );
  try {
    const created = await new PostgresWebSessionRepository(
      client,
    ).createWebSession({
      sessionId: webSessionId,
      userId: id,
      expectedPasswordHash: passwordHash,
      token: {
        raw: randomBytes(32).toString('base64url'),
        hash: webSessionHash,
        // The exchange check compares this with the real database clock.
        expiresAt: new Date(Date.now() + 86_400_000),
      },
      ...(factorId === undefined
        ? {}
        : { mfaProof: { kind: 'totp' as const, factorId, step: 0 } }),
      now: NOW,
    });
    if (!created)
      throw new Error(`could not seed rehearsal Web Session: ${name}`);
  } finally {
    await client.close();
  }

  const value = {
    id,
    username,
    email,
    oldPassword: OLD_PASSWORD,
    oldPasswordHash: passwordHash,
    webSessionId,
    webSessionHash,
    ...(resetTokenHash === undefined ? {} : { resetTokenHash }),
    ...(factorId === undefined ? {} : { factorId }),
  };
  state.cases[name] = value;
  return value;
}

function requireCase(name: string): AccountCase {
  const value = state.cases[name];
  if (value === undefined)
    throw new Error(`account rehearsal case missing: ${name}`);
  return value;
}

async function recordEntryIds(live: LiveContext): Promise<void> {
  const values = Object.values(state.cases);
  const rows = await live.database.pool.query<{
    id: string;
    act: string;
    user_account_id: string | null;
  }>(
    `SELECT id, act, user_account_id FROM security_journal
     WHERE user_account_id = ANY($1::text[])`,
    [values.map(({ id }) => id)],
  );
  const expected: Readonly<Record<string, { act: string; userId: string }>> = {
    passwordReset: {
      act: 'password.reset',
      userId: requireCase('passwordReset').id,
    },
    passwordChange: {
      act: 'password.changed',
      userId: requireCase('passwordChange').id,
    },
    factorChange: {
      act: 'mfa.factor_removed',
      userId: requireCase('factorChange').id,
    },
    recoveryUse: {
      act: 'mfa.recovery_code_consumed',
      userId: requireCase('recoveryUse').id,
    },
    disabled: { act: 'user.disabled', userId: requireCase('disabled').id },
  };
  for (const [name, entry] of Object.entries(expected)) {
    const row = rows.rows.find(
      (candidate) =>
        candidate.act === entry.act &&
        candidate.user_account_id === entry.userId,
    );
    if (row === undefined)
      throw new Error(`account journal entry missing: ${name}`);
    state.entryIds[name] = row.id;
  }
}

async function performActs(live: LiveContext): Promise<void> {
  const hasher = new Argon2PasswordHasher();
  const client = withAuthDatabaseClock(
    createPostgresAuthClient(live.database.connectionString),
    () => NOW,
  );
  try {
    const reset = requireCase('passwordReset');
    if (reset.resetTokenHash === undefined)
      throw new Error('reset token missing');
    const resetResult = await new PostgresPasswordResetTokenRepository(
      client,
      outbox,
    ).consumePasswordReset({
      tokenHash: reset.resetTokenHash,
      passwordHash: await hasher.hash('rehearsal-reset-result'),
      now: NOW,
    });
    if (resetResult.kind !== 'reset')
      throw new Error('password reset writer refused');

    const changed = requireCase('passwordChange');
    const changedOk = await new PostgresPasswordChangeRepository(
      client,
      outbox,
    ).changePassword({
      userId: changed.id,
      expectedPasswordHash: changed.oldPasswordHash,
      passwordHash: await hasher.hash('rehearsal-change-result'),
      session: { kind: 'web', id: changed.webSessionId },
      now: NOW,
      emailDelivery: {
        kind: 'password_changed_notification',
        payload: { email: changed.email },
        createdAt: NOW,
      },
    });
    if (!changedOk) throw new Error('password change writer refused');

    const factor = requireCase('factorChange');
    if (factor.factorId === undefined) throw new Error('factor missing');
    const removed = await new PostgresAuthMfaRepository(
      client,
      outbox,
    ).removeFactor({
      factorId: factor.factorId,
      userId: factor.id,
      email: factor.email,
      expectedPasswordHash: factor.oldPasswordHash,
      emailDelivery: undefined,
      now: NOW,
    });
    if (!removed) throw new Error('factor removal writer refused');

    const recovery = requireCase('recoveryUse');
    await client.transaction(async (transaction) => {
      const admission = await authorizeMfaSession(
        transaction,
        recovery.id,
        { kind: 'recovery', codeHash: hashMfaRecoveryCode(RECOVERY_CODE) },
        NOW,
      );
      if (admission === undefined)
        throw new Error('recovery-code writer refused');
    });

    const disabled = requireCase('disabled');
    const disableResult = await new PostgresUserAccountStatusRepository(
      client,
      invalidateAllInvitations,
    ).disableUserAccount({
      user: disabled.username,
      actorUsername: live.actor,
      requestId: `req_${ulid()}`,
      occurredAt: NOW,
    });
    if (disableResult.kind !== 'disabled')
      throw new Error('account disable writer refused');
  } finally {
    await client.close();
  }
  await recordEntryIds(live);
}

class RollbackProbe extends Error {
  constructor(readonly admitted: boolean) {
    super('rollback rehearsal probe');
  }
}

async function recoveryCodeWorks(
  restored: RestoredContext,
  value: AccountCase,
  code: string,
): Promise<boolean> {
  try {
    await restored.runtime.$transaction(async (transaction) => {
      const admission = await authorizeMfaSession(
        transaction,
        value.id,
        { kind: 'recovery', codeHash: hashMfaRecoveryCode(code) },
        NOW,
      );
      throw new RollbackProbe(admission !== undefined);
    });
  } catch (error) {
    if (error instanceof RollbackProbe) return error.admitted;
    throw error;
  }
  throw new Error('recovery-code rollback probe unexpectedly committed');
}

async function passwordWorks(
  restored: RestoredContext,
  value: AccountCase,
): Promise<boolean | string> {
  const users = new PostgresUserAccountRepository(restored.runtime, outbox);
  try {
    await authenticateCredentials(
      {
        userAccounts: users,
        passwordHasher: new Argon2PasswordHasher(),
        rateLimiter,
      },
      { email: value.email, password: value.oldPassword },
      '203.0.113.20',
    );
    return true;
  } catch (error) {
    if (error instanceof AppError) return error.code;
    throw error;
  }
}

async function factorCodeWorks(
  restored: RestoredContext,
  value: AccountCase,
): Promise<string> {
  const client = createPostgresAuthClient(restored.database.connectionString);
  try {
    const result = await mfaService(client).loginProof(value.id, TOTP_CODE);
    return result.kind;
  } finally {
    await client.close();
  }
}

async function webSessionWorks(
  restored: RestoredContext,
  value: AccountCase,
): Promise<boolean> {
  return (
    (await new PostgresWebSessionRepository(
      restored.runtime,
    ).findExchangeableWebSession({
      tokenHash: value.webSessionHash,
      now: NOW,
    })) !== undefined
  );
}

async function observeGroup(
  restored: RestoredContext,
): Promise<Record<string, unknown>> {
  return {
    entryIds: state.entryIds,
    accountIds: Object.fromEntries(
      Object.entries(state.cases).map(([name, value]) => [name, value.id]),
    ),
    passwordReset: {
      signIn: await passwordWorks(restored, requireCase('passwordReset')),
      webSession: await webSessionWorks(restored, requireCase('passwordReset')),
    },
    passwordChange: {
      signIn: await passwordWorks(restored, requireCase('passwordChange')),
    },
    factorChange: {
      signIn: await passwordWorks(restored, requireCase('factorChange')),
      secondFactor: await factorCodeWorks(
        restored,
        requireCase('factorChange'),
      ),
    },
    recoveryUse: {
      signIn: await passwordWorks(restored, requireCase('recoveryUse')),
      secondFactor: await factorCodeWorks(restored, requireCase('recoveryUse')),
      usedCode: await recoveryCodeWorks(
        restored,
        requireCase('recoveryUse'),
        RECOVERY_CODE,
      ),
      otherCode: await recoveryCodeWorks(
        restored,
        requireCase('recoveryUse'),
        OTHER_RECOVERY_CODE,
      ),
      webSession: await webSessionWorks(restored, requireCase('recoveryUse')),
    },
    disabled: {
      signIn: await passwordWorks(restored, requireCase('disabled')),
      webSession: await webSessionWorks(restored, requireCase('disabled')),
    },
    untouched: {
      signIn: await passwordWorks(restored, requireCase('untouched')),
      factor: await factorCodeWorks(restored, requireCase('untouched')),
    },
  };
}

export const accountRehearsalGroup: RehearsalGroup = {
  sensitiveValues: () =>
    Object.values(state.cases).flatMap((value) => [
      value.username,
      value.email,
      value.oldPassword,
      value.oldPasswordHash,
      value.resetTokenHash ?? '',
      value.webSessionHash,
      RECOVERY_CODE,
      OTHER_RECOVERY_CODE,
      RFC_TOTP_SECRET,
    ]),
  async seed(live) {
    const passwordHash = await new Argon2PasswordHasher().hash(OLD_PASSWORD);
    await seedAccount(live, 'passwordReset', passwordHash, { reset: true });
    await seedAccount(live, 'passwordChange', passwordHash, {});
    await seedAccount(live, 'factorChange', passwordHash, { factor: true });
    await seedAccount(live, 'recoveryUse', passwordHash, {
      factor: true,
      recovery: true,
    });
    await seedAccount(live, 'disabled', passwordHash, {});
    await seedAccount(live, 'untouched', passwordHash, {
      factor: true,
      recovery: true,
    });
  },
  perform: performActs,
  observe: observeGroup,
};
