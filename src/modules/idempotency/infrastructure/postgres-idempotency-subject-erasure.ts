import type { IdempotencySubjectErasurePort } from '@/modules/idempotency/public/subject-erasure';
import {
  type PrismaClient,
  executeRaw,
  organizationTransaction,
  queryRawRows,
} from '@/modules/persistence/persistence.module';

import type { ErasureSubject } from '@/modules/privacy/public/erasure-subject';

const COUNT_PENDING_SQL = `
  SELECT count(*)::int AS pending
  FROM idempotency_records
  WHERE organization_id = $1 AND end_user_id = $2 AND state = 'pending'
`;

// A pending row is an in-flight request: the drain waits for it instead of
// erasing it, so the gateway can still answer and settle it (#2259 D4').
const ERASE_BATCH_SQL = `
  DELETE FROM idempotency_records
  WHERE ctid IN (
    SELECT ctid FROM idempotency_records
    WHERE organization_id = $1
      AND state <> 'pending'
      AND (end_user_id = $2
           OR metering_evidence ->> 'actorId' = $2
           OR response_body ->> 'end_user_id' = $2)
    LIMIT $3
  )
`;

// The same rows ERASE_BATCH_SQL selects: the two predicates change together.
const COUNT_ERASABLE_SQL = `
  SELECT count(*)::int AS erasable
  FROM idempotency_records
  WHERE organization_id = $1
    AND state <> 'pending'
    AND (end_user_id = $2
         OR metering_evidence ->> 'actorId' = $2
         OR response_body ->> 'end_user_id' = $2)
`;

export class PostgresIdempotencySubjectErasure
  implements IdempotencySubjectErasurePort
{
  constructor(private readonly client: PrismaClient) {}

  async countPending(subject: ErasureSubject): Promise<number> {
    return organizationTransaction(
      this.client,
      subject.organizationId,
      async (transaction) => {
        const rows = await queryRawRows<{ pending: number }>(
          transaction,
          COUNT_PENDING_SQL,
          [subject.organizationId, subject.endUserId],
          { pending: 'pg/int4@1' },
        );
        return rows[0]?.pending ?? 0;
      },
    );
  }

  async eraseBatch(subject: ErasureSubject, limit: number): Promise<number> {
    return organizationTransaction(
      this.client,
      subject.organizationId,
      async (transaction) =>
        executeRaw(transaction, ERASE_BATCH_SQL, [
          subject.organizationId,
          subject.endUserId,
          limit,
        ]),
    );
  }

  async countErasable(subject: ErasureSubject): Promise<number> {
    return organizationTransaction(
      this.client,
      subject.organizationId,
      async (transaction) => {
        const rows = await queryRawRows<{ erasable: number }>(
          transaction,
          COUNT_ERASABLE_SQL,
          [subject.organizationId, subject.endUserId],
          { erasable: 'pg/int4@1' },
        );
        return rows[0]?.erasable ?? 0;
      },
    );
  }
}
