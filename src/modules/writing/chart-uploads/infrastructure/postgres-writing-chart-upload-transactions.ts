import type { Prisma, PrismaClient } from '@prisma-client/client';

import { AppError } from '@/common/errors/app-error';
import { storeUnavailable } from '@/common/errors/upload-errors';
import { databaseUnavailableError } from '@/common/postgres/postgres-unavailable-error';
import { organizationTransaction } from '@/modules/persistence/persistence.module';

// Prisma's query path cannot deserialize PostgreSQL's void result.
export const WRITING_CHART_LOCK_SQL =
  'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))';

/** An operator requested this asset's revocation: it may never publish (#1206). */
export async function isRevoked(
  client: Prisma.TransactionClient | PrismaClient,
  assetId: string,
): Promise<boolean> {
  const fence = await client.writingChartRevocationAudit.findFirst({
    where: { assetId, phase: 'requested' },
    select: { id: true },
  });
  return fence !== null;
}

/** The erasure workflow retries a database outage, so it reads as one. */
export async function writingChartErasureTransaction<T>(
  client: PrismaClient,
  organizationId: string,
  run: (client: Prisma.TransactionClient) => Promise<T>,
): Promise<T> {
  try {
    return await organizationTransaction(client, organizationId, run);
  } catch (error) {
    if (error instanceof AppError) throw error;
    throw databaseUnavailableError(error, 'Writing chart store unavailable');
  }
}

export async function lockWritingChart(
  client: Prisma.TransactionClient,
  key: string,
): Promise<void> {
  await client.$executeRawUnsafe(WRITING_CHART_LOCK_SQL, key);
}

export async function writingChartTransaction<T>(
  client: PrismaClient,
  organizationId: string,
  run: (client: Prisma.TransactionClient) => Promise<T>,
): Promise<T> {
  try {
    return await organizationTransaction(client, organizationId, run);
  } catch (error) {
    if (error instanceof AppError) throw error;
    throw storeUnavailable(
      'INTERNAL_ERROR',
      'Writing chart store is unavailable',
      false,
      error,
    );
  }
}

export async function writingChartRun<T>(
  operation: () => Promise<T>,
): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    if (error instanceof AppError) throw error;
    throw storeUnavailable(
      'INTERNAL_ERROR',
      'Writing chart store is unavailable',
      false,
      error,
    );
  }
}
