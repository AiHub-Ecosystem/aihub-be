import { createOperatorMeteringClient } from '@/cli/clients/operator/operator-metering-client';
import { internalError } from '@/common/errors/app-error';
import {
  IDEMPOTENCY_RETENTION_BATCH_SIZE,
  PostgresIdempotencyRepository,
} from '@/modules/idempotency/infrastructure/postgres-idempotency.repository';
import { PostgresWritingEmbedGradeReservationRepository } from '@/modules/writing/grading/infrastructure/postgres-writing-embed-grade-reservation.repository';
import { PostgresWritingEmbedSessionRepository } from '@/modules/writing/grading/infrastructure/postgres-writing-embed-session.repository';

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
): Promise<{
  readonly idempotencyDeleted: number;
  readonly writingEmbedSessionsDeleted: number;
  readonly writingEmbedGradeReservationsDeleted: number;
}> {
  const client = await createOperatorMeteringClient(databaseUrl);
  try {
    const repository = new PostgresIdempotencyRepository(client);
    const embedSessions = new PostgresWritingEmbedSessionRepository(client);
    const gradeReservations =
      new PostgresWritingEmbedGradeReservationRepository(client);
    let idempotencyDeleted = 0;
    let writingEmbedSessionsDeleted = 0;
    let writingEmbedGradeReservationsDeleted = 0;
    for (;;) {
      const batch = await repository.cleanupExpired(cutoff, batchSize);
      const sessionBatch = await embedSessions.deleteExpired(cutoff, batchSize);
      const reservationBatch = await gradeReservations.deleteExpired(
        cutoff,
        batchSize,
      );
      idempotencyDeleted += batch;
      writingEmbedSessionsDeleted += sessionBatch;
      writingEmbedGradeReservationsDeleted += reservationBatch;
      if (
        batch < batchSize &&
        sessionBatch < batchSize &&
        reservationBatch < batchSize
      ) {
        return {
          idempotencyDeleted,
          writingEmbedSessionsDeleted,
          writingEmbedGradeReservationsDeleted,
        };
      }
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
  const cleanupResult =
    cleanup === undefined
      ? await cleanupExpired(input.databaseUrl, cutoff, batchSize)
      : {
          idempotencyDeleted: await drainBatches(
            async (size) => cleanup(cutoff, size),
            batchSize,
          ),
          writingEmbedSessionsDeleted: 0,
          writingEmbedGradeReservationsDeleted: 0,
        };
  const emit = input.emit ?? console.log;
  emit(
    JSON.stringify({
      event: 'idempotency_cleanup_completed',
      cutoff: cutoff.toISOString(),
      cutoff_source: input.cutoffSource ?? 'process',
      deleted: cleanupResult.idempotencyDeleted,
      writing_embed_sessions_deleted: cleanupResult.writingEmbedSessionsDeleted,
      writing_embed_grade_reservations_deleted:
        cleanupResult.writingEmbedGradeReservationsDeleted,
    }),
  );
  return cleanupResult.idempotencyDeleted;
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
