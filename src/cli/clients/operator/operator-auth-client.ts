import type { PrismaClientHolder } from '@/modules/persistence/persistence.module';
import { operatorPostgresApplicationName } from './operator-postgres-application-name';

export async function createOperatorAuthClient(
  databaseUrl: string,
  role: 'control-plane' | 'runtime' = 'control-plane',
): Promise<PrismaClientHolder['prisma'] & { close(): Promise<void> }> {
  const { createOperatorPrismaClient } = await import(
    '@/modules/persistence/infrastructure/prisma-client'
  );
  const holder = createOperatorPrismaClient(
    role,
    databaseUrl,
    operatorPostgresApplicationName(role),
  );
  return Object.assign(holder.prisma, {
    close: async () => holder.close(),
  });
}
