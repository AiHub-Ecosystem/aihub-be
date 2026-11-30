import type { PrismaClientHolder } from '@/modules/persistence/persistence.module';

import type {
  ReleaseClosingAccountMemberships,
  UserAccountClosurePort,
} from './application/user-account-closure.port';
import type { UserAccountStatusPort } from './application/user-account-status.port';
import type { AuthTransactionClient } from './infrastructure/auth-prisma';
import { PostgresUserAccountClosureRepository } from './infrastructure/postgres-user-account-closure.repository';
import { PostgresUserAccountStatusRepository } from './infrastructure/postgres-user-account-status.repository';

/** Binds user-account status persistence for Operator commands. */
export function createOperatorUserAccountStatusRepository(
  prisma: PrismaClientHolder['prisma'],
): UserAccountStatusPort {
  return new PostgresUserAccountStatusRepository(prisma);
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
