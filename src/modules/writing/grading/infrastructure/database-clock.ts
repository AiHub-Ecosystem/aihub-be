import { internalError } from '@/common/errors/app-error';
import type { Prisma, PrismaClient } from '@prisma-client/client';

const DATABASE_CLOCK_SQL = 'SELECT clock_timestamp() AS now';

/**
 * The database clock, read on the caller's transaction when it has one: the
 * submission boundary and the grade commit times must come from one clock
 * (ADR-0254 decision 16).
 */
export async function databaseNow(
  client: PrismaClient,
  transaction?: unknown,
): Promise<Date> {
  const queryClient =
    transaction === undefined
      ? client
      : (transaction as Prisma.TransactionClient);
  const rows =
    await queryClient.$queryRawUnsafe<{ now: Date }[]>(DATABASE_CLOCK_SQL);
  const row = rows[0];
  if (row === undefined) {
    throw internalError('database clock returned no row');
  }
  return row.now;
}
