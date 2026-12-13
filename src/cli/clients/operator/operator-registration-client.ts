import type { PendingRegistrationRecordPort } from '@/modules/auth/public/pending-registration-expiry';

import { operatorPostgresApplicationName } from './operator-postgres-application-name';

export async function createOperatorRegistrationClient(
  databaseUrl: string,
): Promise<PendingRegistrationRecordPort & { close(): Promise<void> }> {
  const [
    { createOperatorPrismaClient },
    { createOperatorPendingRegistrationRecords },
  ] = await Promise.all([
    import('@/modules/persistence/infrastructure/prisma-client'),
    import('@/modules/auth/public/pending-registration-expiry'),
  ]);
  const holder = createOperatorPrismaClient(
    'control-plane',
    databaseUrl,
    operatorPostgresApplicationName('control-plane'),
  );
  return Object.assign(
    createOperatorPendingRegistrationRecords(holder.prisma),
    { close: async () => holder.close() },
  );
}
