import { createOperatorMeteringClient } from '@/cli/clients/operator/operator-metering-client';
import { internalError } from '@/common/errors/app-error';
import {
  IDEMPOTENCY_RETENTION_BATCH_SIZE,
  PostgresIdempotencyRepository,
} from '@/modules/idempotency/infrastructure/postgres-idempotency.repository';

export interface IdempotencyCleanupCliInput {
  readonly databaseUrl: string;
  readonly now?: Date;
  readonly cutoffSource?: 'process' | 'database';
  readonly cleanup?: (cutoff: Date, batchSize: number) => Promise<number>;
  readonly batchSize?: number;
  readonly emit?: (line: string) => void;
}

async function cleanupExpired(
  databaseUrl: string,
  cutoff: Date,
  batchSize: number,
): Promise<number> {
  const client = await createOperatorMeteringClient(databaseUrl);
  try {
    const repository = new PostgresIdempotencyRepository(client);
    let deleted = 0;
    for (;;) {
      const batch = await repository.cleanupExpired(cutoff, batchSize);
      deleted += batch;
      if (batch < batchSize) return deleted;
    }
  } finally {
    await client.close();
  }
}

export async function runIdempotencyCleanupCommand(
  input: IdempotencyCleanupCliInput,
): Promise<number> {
  if (input.databaseUrl.trim().length === 0) {
    throw internalError('DATABASE_URL is required');
  }

  const cutoff = input.now ?? new Date();
  const batchSize = input.batchSize ?? IDEMPOTENCY_RETENTION_BATCH_SIZE;
  const cleanup = input.cleanup;
  const deleted =
    cleanup === undefined
      ? await cleanupExpired(input.databaseUrl, cutoff, batchSize)
      : await drainBatches(async (size) => cleanup(cutoff, size), batchSize);
  const emit = input.emit ?? console.log;
  emit(
    JSON.stringify({
      event: 'idempotency_cleanup_completed',
      cutoff: cutoff.toISOString(),
      cutoff_source: input.cutoffSource ?? 'process',
      deleted,
    }),
  );
  return deleted;
}

async function drainBatches(
  cleanup: (batchSize: number) => Promise<number>,
  batchSize: number,
): Promise<number> {
  let total = 0;
  for (;;) {
    const batch = await cleanup(batchSize);
    total += batch;
    if (batch < batchSize) return total;
  }
}
