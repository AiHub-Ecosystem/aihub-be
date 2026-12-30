import { internalError } from '@/common/errors/app-error';
import {
  type PrismaClient,
  type PrismaTransactionClient,
  executeRaw,
  organizationTransaction,
  queryRawRows,
} from '@/modules/persistence/persistence.module';

import type {
  ReserveEmbedGradeResult,
  WritingEmbedGradeReservationRepositoryPort,
} from '@/modules/writing/grading/application/embed-session/writing-embed-grade-reservation.port';

const LOCK_EXERCISE_FOR_SESSION_GRADE_SQL = `
  SELECT exercise_id
  FROM writing_practice_exercises
  WHERE exercise_id = $1
    AND environment = $2
    AND organization_id = $3
    AND end_user_id = $4
  FOR NO KEY UPDATE
`;

const DATABASE_CLOCK_SQL = 'SELECT clock_timestamp() AS now';

const EARLIEST_FREE_SLOT_AT_LIMIT_SQL = `
  SELECT CASE WHEN COUNT(*) >= $4 THEN MIN(expires_at) END AS earliest_free_at
  FROM (
    SELECT expires_at
    FROM writing_embed_grade_reservations
    WHERE exercise_id = $1
      AND question_no = $2
      AND reserved_at > $3::timestamptz
      AND expires_at > $5::timestamptz
    ORDER BY reserved_at DESC
    LIMIT $4
  ) AS recent
`;

const INSERT_RESERVATION_SQL = `
  INSERT INTO writing_embed_grade_reservations (
    reservation_id,
    exercise_id,
    environment,
    organization_id,
    end_user_id,
    question_no,
    state,
    reserved_at,
    expires_at,
    consumed_at
  )
  VALUES ($1, $2, $3, $4, $5, $6, 'reserved', $7::timestamptz, $8::timestamptz, NULL)
`;

const CONSUME_RESERVATION_SQL = `
  UPDATE writing_embed_grade_reservations
  SET state = 'consumed',
      consumed_at = clock_timestamp(),
      expires_at = reserved_at + interval '24 hours'
  WHERE reservation_id = $1
    AND state = 'reserved'
  RETURNING reservation_id
`;

const RELEASE_RESERVATION_SQL = `
  DELETE FROM writing_embed_grade_reservations
  WHERE reservation_id = $1
    AND state = 'reserved'
`;

const DELETE_EXPIRED_RESERVATIONS_SQL = `
  WITH expired AS (
    SELECT reservation_id
    FROM writing_embed_grade_reservations
    WHERE expires_at <= $1::timestamptz
    ORDER BY expires_at
    LIMIT $2
    FOR UPDATE SKIP LOCKED
  )
  DELETE FROM writing_embed_grade_reservations r
  USING expired e
  WHERE r.reservation_id = e.reservation_id
  RETURNING r.reservation_id
`;

export class PostgresWritingEmbedGradeReservationRepository
  implements WritingEmbedGradeReservationRepositoryPort
{
  constructor(private readonly client: PrismaClient) {}

  async reserve(input: {
    readonly reservationId: string;
    readonly owner: {
      readonly environment: string;
      readonly organizationId: string;
      readonly endUserId: string;
    };
    readonly exerciseId: string;
    readonly questionNo: number;
    readonly limit: number;
    readonly windowMs: number;
    readonly leaseMs: number;
  }): Promise<ReserveEmbedGradeResult> {
    return organizationTransaction(
      this.client,
      input.owner.organizationId,
      async (transaction) => {
        const locked = await queryRawRows<{ exercise_id: string }>(
          transaction,
          LOCK_EXERCISE_FOR_SESSION_GRADE_SQL,
          [
            input.exerciseId,
            input.owner.environment,
            input.owner.organizationId,
            input.owner.endUserId,
          ],
          { exercise_id: 'pg/text@1' },
        );
        if (locked.length === 0) {
          return { kind: 'not_found' };
        }
        const clockRows = await queryRawRows<{ now: Date }>(
          transaction,
          DATABASE_CLOCK_SQL,
          [],
          { now: 'pg/timestamptz-date@1' },
        );
        const now = clockRows[0]?.now;
        if (now === undefined) {
          throw internalError('database clock returned no row');
        }
        const windowStart = new Date(now.getTime() - input.windowMs);
        const slotRows = await queryRawRows<{ earliest_free_at: Date | null }>(
          transaction,
          EARLIEST_FREE_SLOT_AT_LIMIT_SQL,
          [input.exerciseId, input.questionNo, windowStart, input.limit, now],
          { earliest_free_at: 'pg/timestamptz-date@1' },
        );
        const earliestFreeAt = slotRows[0]?.earliest_free_at ?? null;
        if (earliestFreeAt !== null) {
          return {
            kind: 'limit_exceeded',
            retryAfterMs: Math.max(
              1,
              Math.ceil(earliestFreeAt.getTime() - now.getTime()),
            ),
          };
        }
        const expiresAt = new Date(now.getTime() + input.leaseMs);
        await queryRawRows<{ reservation_id: string }>(
          transaction,
          INSERT_RESERVATION_SQL,
          [
            input.reservationId,
            input.exerciseId,
            input.owner.environment,
            input.owner.organizationId,
            input.owner.endUserId,
            input.questionNo,
            now,
            expiresAt,
          ],
          { reservation_id: 'pg/text@1' },
        );
        return { kind: 'reserved', reservationId: input.reservationId };
      },
    );
  }

  async consume(transaction: unknown, reservationId: string): Promise<void> {
    const client = transaction as PrismaTransactionClient;
    await queryRawRows<{ reservation_id: string }>(
      client,
      CONSUME_RESERVATION_SQL,
      [reservationId],
      { reservation_id: 'pg/text@1' },
    );
  }

  async release(reservationId: string): Promise<void> {
    await executeRaw(this.client, RELEASE_RESERVATION_SQL, [reservationId]);
  }

  async deleteExpired(cutoff: Date, limit: number): Promise<number> {
    const rows = await queryRawRows<{ reservation_id: string }>(
      this.client,
      DELETE_EXPIRED_RESERVATIONS_SQL,
      [cutoff, limit],
      { reservation_id: 'pg/text@1' },
    );
    return rows.length;
  }
}
