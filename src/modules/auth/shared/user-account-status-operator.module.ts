import {
  type PrismaClientHolder,
  queryRawRows,
} from '@/modules/persistence/persistence.module';

import type {
  ReleaseClosingAccountMemberships,
  UserAccountClosurePort,
} from './application/user-account-closure.port';
import type {
  InvalidateAllInvitations,
  UserAccountStatusPort,
} from './application/user-account-status.port';
import { isAccountStatus } from './infrastructure/auth-row';
import {
  type AuthSqlClient,
  type AuthTransactionClient,
  authQueryRows,
} from './infrastructure/persistence/auth-prisma';
import { PostgresUserAccountClosureRepository } from './infrastructure/persistence/postgres-user-account-closure.repository';
import { PostgresUserAccountStatusRepository } from './infrastructure/persistence/postgres-user-account-status.repository';

export async function lockUserAccountStatus(
  transaction: AuthSqlClient,
  userId: string,
): Promise<string | undefined> {
  const [account] = await queryRawRows<{ status: string }>(
    transaction,
    '\n    SELECT status FROM user_accounts WHERE id = $1 FOR SHARE\n  ',
    [userId],
    { status: 'pg/text@1' },
  );
  return account?.status;
}

export async function tryLockNonClosedUserAccount(
  transaction: AuthTransactionClient,
  userId: string,
): Promise<boolean> {
  const [account] = await authQueryRows(
    transaction,
    'SELECT status FROM user_accounts WHERE id = $1 FOR SHARE SKIP LOCKED',
    [userId],
    { status: 'pg/text@1' },
  );
  const status = account?.['status'];
  return isAccountStatus(status) && status !== 'closed';
}

/** Binds user-account status persistence for Operator commands. */
export function createOperatorUserAccountStatusRepository(
  prisma: PrismaClientHolder['prisma'],
  invalidateInvitations: InvalidateAllInvitations<AuthTransactionClient>,
): UserAccountStatusPort {
  return new PostgresUserAccountStatusRepository(prisma, invalidateInvitations);
}

/**
 * Binds Account closure for Operator commands. The CLI composition root
 * supplies Identity's membership release, so Auth imports nothing from
 * Identity (ADR-0210).
 */
export function createOperatorUserAccountClosureRepository(
  prisma: PrismaClientHolder['prisma'],
  releaseMemberships: ReleaseClosingAccountMemberships<AuthTransactionClient>,
): UserAccountClosurePort {
  return new PostgresUserAccountClosureRepository(prisma, releaseMemberships);
}
