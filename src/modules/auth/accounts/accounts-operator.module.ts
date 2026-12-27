import type { PrismaClientHolder } from '@/modules/persistence/persistence.module';

import type { PendingRegistrationRecordPort } from './application/expire-pending-registrations';
import type { MembershipRetentionPredicate } from './application/pending-registration-membership.port';
import { PostgresPendingRegistrationRecords } from './infrastructure/postgres-pending-registration-records';

/**
 * Binds pending-registration persistence for the Operator surface. The CLI
 * composition root supplies Identity's membership retention predicate, so
 * Auth imports nothing from Identity (#2631).
 */
export function createOperatorPendingRegistrationRecords(
  prisma: PrismaClientHolder['prisma'],
  membershipRetention: MembershipRetentionPredicate,
): PendingRegistrationRecordPort {
  return new PostgresPendingRegistrationRecords(prisma, membershipRetention);
}
