import type { LocalAccountStatus } from '@/modules/auth/local-credentials/public/local-auth';
import {
  type AuthTransactionClient,
  authQueryRows,
} from '@/modules/auth/shared/infrastructure/persistence/auth-prisma';
import {
  accountStatus,
  revokeAccountSessions,
} from '@/modules/auth/shared/infrastructure/user-account-status-transaction';

export interface LockedReplayAccount {
  readonly id: string;
  readonly username: string;
  readonly status: LocalAccountStatus;
}

export async function lockAccountForSecurityJournalReplay(
  transaction: AuthTransactionClient,
  userAccountId: string,
): Promise<LockedReplayAccount | undefined> {
  const [account] = await authQueryRows<{
    id: string;
    username: string;
    status: string;
  }>(
    transaction,
    'SELECT id, username, status FROM user_accounts WHERE id = $1 FOR UPDATE',
    [userAccountId],
    {
      id: 'pg/text@1',
      username: 'pg/text@1',
      status: 'pg/text@1',
    },
  );
  return account === undefined
    ? undefined
    : {
        id: account.id,
        username: account.username,
        status: accountStatus(account.status),
      };
}

async function lockPasswordIdentity(
  transaction: AuthTransactionClient,
  userAccountId: string,
): Promise<readonly { id: string }[]> {
  return await authQueryRows<{ id: string }>(
    transaction,
    `SELECT id FROM auth_identities
     WHERE user_account_id = $1 AND provider = 'password'
     ORDER BY id FOR UPDATE`,
    [userAccountId],
    { id: 'pg/text@1' },
  );
}

export async function invalidatePasswordInTransaction(
  transaction: AuthTransactionClient,
  input: {
    readonly userAccountId: string;
    readonly passwordHash?: string;
    readonly at: Date;
  },
): Promise<'changed' | 'already_satisfied'> {
  const identities = await lockPasswordIdentity(
    transaction,
    input.userAccountId,
  );
  if (identities.length === 0) return 'already_satisfied';
  if (input.passwordHash !== undefined) {
    await transaction.orm.public.AuthIdentity.where({
      userAccountId: input.userAccountId,
      provider: 'password',
    }).updateAndCount({
      passwordHash: input.passwordHash,
      updatedAt: input.at,
    });
  }
  await revokeAccountSessions(transaction, input.userAccountId, input.at);
  return 'changed';
}

export async function invalidateFactorAndPasswordInTransaction(
  transaction: AuthTransactionClient,
  input: {
    readonly userAccountId: string;
    readonly passwordHash?: string;
    readonly at: Date;
  },
): Promise<'changed' | 'already_satisfied'> {
  const identities = await lockPasswordIdentity(
    transaction,
    input.userAccountId,
  );
  const [factor] = await authQueryRows<{ factor_id: string }>(
    transaction,
    'SELECT factor_id FROM user_mfa_factors WHERE user_account_id = $1 FOR UPDATE',
    [input.userAccountId],
    { factor_id: 'pg/text@1' },
  );
  if (identities.length === 0 && factor === undefined)
    return 'already_satisfied';
  if (identities.length > 0 && input.passwordHash !== undefined) {
    await transaction.orm.public.AuthIdentity.where({
      userAccountId: input.userAccountId,
      provider: 'password',
    }).updateAndCount({
      passwordHash: input.passwordHash,
      updatedAt: input.at,
    });
  }
  await transaction.orm.public.UserMfaRecoveryCode.where({
    userAccountId: input.userAccountId,
  }).deleteAndCount();
  await transaction.orm.public.UserMfaFactor.where({
    userAccountId: input.userAccountId,
  }).deleteAndCount();
  await revokeAccountSessions(transaction, input.userAccountId, input.at);
  return 'changed';
}

export async function consumeRecoveryCodesInTransaction(
  transaction: AuthTransactionClient,
  userAccountId: string,
  at: Date,
): Promise<'changed' | 'already_satisfied'> {
  const result = await transaction.orm.public.UserMfaRecoveryCode.where({
    userAccountId,
    consumedAt: null,
  }).updateAndCount({ consumedAt: at });
  return result === 0 ? 'already_satisfied' : 'changed';
}
