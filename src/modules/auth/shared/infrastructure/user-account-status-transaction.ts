import { AppError } from '@/common/errors/app-error';
import {
  databaseUnavailableError,
  isPostgresUnavailable,
} from '@/common/postgres/postgres-unavailable-error';
import type { LocalAccountStatus } from '@/modules/auth/local-credentials/public/local-auth';
import type { UserAccountClosureReason } from '@/modules/auth/shared/application/user-account-closure.port';
import { disableDecision } from '@/modules/auth/shared/application/user-account-status.policy';
import type {
  DisableUserAccountResult,
  RevokedSessionsCount,
} from '@/modules/auth/shared/application/user-account-status.port';
import {
  authStoreError,
  isAccountStatus,
} from '@/modules/auth/shared/infrastructure/auth-row';
import {
  type AuthRepositoryClient,
  type AuthSqlClient,
  type AuthTransactionClient,
  authQueryRows,
  authTransaction,
} from '@/modules/auth/shared/infrastructure/persistence/auth-prisma';
import { recordSecurityJournalEntry } from '@/modules/persistence/persistence.module';
import { and } from '@prisma/orm-postgres/orm-client';
import { ulid } from 'ulid';

/*
 * The statements every operator status act runs inside its transaction:
 * resolve the actor, lock the target, end sessions, append the status audit
 * (ADR-0158, ADR-0209, ADR-0210).
 */

/**
 * Takes up front the key-share lock the status audit's actor reference would
 * take at insert, so the actor's account is locked before any token rows, as
 * every other writer orders them (ADR-0217).
 */
const FIND_ACTIVE_ACTOR_SQL = `
  SELECT id
  FROM user_accounts
  WHERE username = $1 AND status = 'active'
  FOR KEY SHARE
`;

const LOCK_USER_ACCOUNT_SQL = `
  SELECT id, username, status, email_verified_at
  FROM user_accounts
  WHERE id = $1 OR username = $1
  FOR UPDATE
`;
const ACTIVE_ACTOR_CODECS = { id: 'pg/text@1' } as const;
const LOCKED_USER_ACCOUNT_CODECS = {
  id: 'pg/text@1',
  username: 'pg/text@1',
  status: 'pg/text@1',
  email_verified_at: { codecId: 'pg/timestamptz-date@1', nullable: true },
} as const;

export function accountStatus(value: string): LocalAccountStatus {
  if (!isAccountStatus(value)) {
    throw authStoreError('User account row has an unknown status');
  }
  return value;
}

export function rethrowDatabaseFailure(error: unknown): never {
  if (error instanceof AppError) {
    throw error;
  }
  if (isPostgresUnavailable(error)) {
    throw databaseUnavailableError(error);
  }
  throw error;
}

export async function findActiveActorId(
  transaction: AuthSqlClient,
  username: string,
): Promise<string | undefined> {
  const actorRows = await authQueryRows<{ id: string }>(
    transaction,
    FIND_ACTIVE_ACTOR_SQL,
    [username],
    ACTIVE_ACTOR_CODECS,
  );
  return actorRows[0]?.id;
}

interface LockedTarget {
  readonly id: string;
  readonly username: string;
  readonly status: LocalAccountStatus;
  /** The durable Email Verification Proof; NULL means the account never proved its email (ADR-0272). */
  readonly emailVerifiedAt: Date | null;
}

/**
 * Resolves the operator's active account, then locks the target account row
 * so the status act decides against a status nothing else can change.
 */
export async function lockActorAndTarget(
  transaction: AuthSqlClient,
  input: { readonly user: string; readonly actorUsername: string },
): Promise<
  | { readonly kind: 'actor_invalid' }
  | { readonly kind: 'user_not_found' }
  | {
      readonly kind: 'found';
      readonly actorId: string;
      readonly target: LockedTarget;
    }
> {
  const actorId = await findActiveActorId(transaction, input.actorUsername);
  if (actorId === undefined) return { kind: 'actor_invalid' };
  const row = (
    await authQueryRows<{
      id: string;
      username: string;
      status: string;
      email_verified_at: Date | null;
    }>(
      transaction,
      LOCK_USER_ACCOUNT_SQL,
      [input.user],
      LOCKED_USER_ACCOUNT_CODECS,
    )
  )[0];
  if (row === undefined) return { kind: 'user_not_found' };
  return {
    kind: 'found',
    actorId,
    target: {
      id: row.id,
      username: row.username,
      status: accountStatus(row.status),
      emailVerifiedAt: row.email_verified_at,
    },
  };
}

/**
 * Runs `apply` in one transaction with the actor resolved and the target
 * row locked, or returns the lock's early refusal as-is. The shared
 * skeleton of the status repositories (register N3).
 */
export async function withLockedActorAndTarget<T>(
  client: AuthRepositoryClient,
  input: { readonly user: string; readonly actorUsername: string },
  apply: (
    transaction: AuthTransactionClient,
    locked: { readonly actorId: string; readonly target: LockedTarget },
  ) => Promise<T>,
): Promise<
  T | { readonly kind: 'actor_invalid' } | { readonly kind: 'user_not_found' }
> {
  try {
    return await authTransaction(client, async (transaction) => {
      const locked = await lockActorAndTarget(transaction, input);
      if (locked.kind !== 'found') return locked;
      return apply(transaction, locked);
    });
  } catch (error) {
    rethrowDatabaseFailure(error);
  }
}

type StatusAuditTransition = {
  readonly userAccountId: string;
  readonly actorUserAccountId: string;
  readonly actorSource?: 'authenticated_user' | 'self_declared_operator';
  readonly action:
    | 'user_account.disabled'
    | 'user_account.restored'
    | 'user_account.closed'
    | 'user_account.verification_reopened';
  readonly reason?: UserAccountClosureReason;
  /** The status the act found and the status it wrote; required for every per-account act (ADR-0272). */
  readonly fromStatus: LocalAccountStatus;
  readonly toStatus: LocalAccountStatus;
  readonly requestId: string;
  readonly occurredAt: Date;
};

type GlobalStatusAudit = {
  readonly userAccountId: null;
  readonly actorUserAccountId: string;
  readonly actorSource?: 'authenticated_user' | 'self_declared_operator';
  readonly action:
    | 'refresh_session.revoked_all'
    | 'one_time_token.invalidated_all';
  readonly requestId: string;
  readonly occurredAt: Date;
};

export async function recordStatusAudit(
  transaction: AuthTransactionClient,
  input: StatusAuditTransition | GlobalStatusAudit,
): Promise<void> {
  const auditId = `uasa_${ulid()}`;
  const transition = 'fromStatus' in input ? input : undefined;
  await transaction.orm.public.UserAccountStatusAudit.create({
    id: auditId,
    userAccountId: input.userAccountId,
    actorUserAccountId: input.actorUserAccountId,
    actorSource: input.actorSource ?? 'self_declared_operator',
    action: input.action,
    reason: transition?.reason ?? null,
    fromStatus: transition?.fromStatus ?? null,
    toStatus: transition?.toStatus ?? null,
    requestId: input.requestId,
    occurredAt: input.occurredAt,
  });
}

/** Cancels unused capabilities under the account lock with signedInAt; only sign-in spends them. */
export async function cancelVerificationSignIn(
  transaction: AuthTransactionClient,
  userAccountId: string,
  at: Date,
): Promise<number> {
  const result = await transaction.orm.public.EmailVerificationToken.where(
    (f) =>
      and(
        f.userAccountId.eq(userAccountId),
        f.consumedReason.eq('verified'),
        f.browserBindingHash.neq(null),
        f.signedInAt.eq(null),
      ),
  ).updateAndCount({ signedInAt: at });
  return result;
}

/** Ends every session and open credential of one account (ADR-0158). */
export async function revokeAccountSessions(
  transaction: AuthTransactionClient,
  userAccountId: string,
  at: Date,
): Promise<RevokedSessionsCount> {
  const refreshResult = await transaction.orm.public.RefreshToken.where({
    userAccountId,
    revokedAt: null,
  }).updateAndCount({ revokedAt: at });
  const webSessionResult = await transaction.orm.public.WebSession.where({
    userAccountId,
    revokedAt: null,
  }).updateAndCount({ revokedAt: at });
  const verificationResult =
    await transaction.orm.public.EmailVerificationToken.where({
      userAccountId,
      consumedAt: null,
    }).updateAndCount({ consumedAt: at, consumedReason: 'superseded' });
  const passwordResetResult =
    await transaction.orm.public.PasswordResetToken.where({
      userAccountId,
      consumedAt: null,
    }).updateAndCount({ consumedAt: at });
  const verificationSignIns = await cancelVerificationSignIn(
    transaction,
    userAccountId,
    at,
  );
  return {
    refreshTokens: refreshResult,
    webSessions: webSessionResult,
    verificationTokens: verificationResult,
    passwordResetTokens: passwordResetResult,
    verificationSignIns,
  };
}

export async function disableUserAccountInTransaction(
  transaction: AuthTransactionClient,
  input: {
    readonly userId: string;
    readonly username: string;
    readonly status: LocalAccountStatus;
    readonly actorId: string;
    readonly requestId: string;
    readonly occurredAt: Date;
  },
): Promise<DisableUserAccountResult> {
  const decision = disableDecision(input.status);
  if (decision !== 'apply') {
    return {
      kind: decision === 'refuse' ? 'account_closed' : 'unchanged',
      userId: input.userId,
      username: input.username,
    };
  }

  await transaction.orm.public.UserAccount.where({
    id: input.userId,
  }).updateFirst({ status: 'disabled', updatedAt: input.occurredAt });
  const revokedSessions = await revokeAccountSessions(
    transaction,
    input.userId,
    input.occurredAt,
  );
  await recordStatusAudit(transaction, {
    userAccountId: input.userId,
    actorUserAccountId: input.actorId,
    action: 'user_account.disabled',
    fromStatus: input.status,
    toStatus: 'disabled',
    requestId: input.requestId,
    occurredAt: input.occurredAt,
  });
  await recordSecurityJournalEntry(transaction, {
    act: 'user.disabled',
    userAccountId: input.userId,
    state: {},
  });
  return {
    kind: 'disabled',
    userId: input.userId,
    username: input.username,
    revokedSessions,
  };
}
