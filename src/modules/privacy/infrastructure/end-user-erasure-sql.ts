import type { PrismaClient } from '@prisma-client/client';

import {
  type OrganizationTransactionClient,
  isRowlessWrite,
  postgresError,
} from '@/modules/persistence/persistence.module';

export type ErasureSqlClient = PrismaClient | OrganizationTransactionClient;
/** Non-terminal workflows fence the subject in both tiers; action_required keeps the fence (#2259 D2). */
export const FENCED_STATUSES = "('in_progress', 'action_required')";

export async function queryRows<T extends object = Record<string, unknown>>(
  client: ErasureSqlClient,
  text: string,
  values: readonly unknown[],
): Promise<readonly T[]> {
  try {
    if (!isRowlessWrite(text))
      // arch-check: shared wrapper binds values separately
      return await client.$queryRawUnsafe<readonly T[]>(text, ...values);
    // arch-check: shared wrapper binds values separately
    await client.$executeRawUnsafe(text, ...values);
    return [];
  } catch (error) {
    throw postgresError(error);
  }
}
