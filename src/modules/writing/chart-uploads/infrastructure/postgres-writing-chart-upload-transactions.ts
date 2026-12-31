import {
  type PrismaClient,
  type PrismaTransactionClient,
  executeRaw,
  organizationTransaction,
} from '@/modules/persistence/persistence.module';

import { AppError } from '@/common/errors/app-error';
import { storeUnavailable } from '@/common/errors/upload-errors';
import { databaseUnavailableError } from '@/common/postgres/postgres-unavailable-error';

// Prisma's query path cannot deserialize PostgreSQL's void result.
export const WRITING_CHART_LOCK_SQL =
  'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))';

export interface WritingChartRevocationLookup {
  readonly orm: {
    readonly public: {
      readonly WritingChartRevocationAudit: {
        where(where: {
          readonly assetId: string;
          readonly phase: 'requested';
        }): {
          select(field: 'id'): {
            first(): Promise<{ readonly id: string } | null>;
          };
        };
      };
    };
  };
}

/** An operator requested this asset's revocation: it may never publish (#1206). */
export async function isRevoked(
  client: WritingChartRevocationLookup,
  assetId: string,
): Promise<boolean> {
  const fence = await client.orm.public.WritingChartRevocationAudit.where({
    assetId,
    phase: 'requested',
  })
    .select('id')
    .first();
  return fence !== null;
}

/** The erasure workflow retries a database outage, so it reads as one. */
export async function writingChartErasureTransaction<T>(
  client: PrismaClient,
  organizationId: string,
  run: (client: PrismaTransactionClient) => Promise<T>,
): Promise<T> {
  try {
    return await organizationTransaction(client, organizationId, run);
  } catch (error) {
    if (error instanceof AppError) throw error;
    throw databaseUnavailableError(error, 'Writing chart store unavailable');
  }
}

export async function lockWritingChart(
  client: PrismaTransactionClient,
  key: string,
): Promise<void> {
  await executeRaw(client, WRITING_CHART_LOCK_SQL, [key]);
}

export async function writingChartTransaction<T>(
  client: PrismaClient,
  organizationId: string,
  run: (client: PrismaTransactionClient) => Promise<T>,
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
