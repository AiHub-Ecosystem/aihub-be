import { isUsableCount } from '@/common/counts/is-usable-count';
import { internalError } from '@/common/errors/app-error';
import type {
  BillingIdentities,
  BillingIdentityReader,
} from '@/modules/metering/billing/application/billing-identity.port';
import {
  type UsageRetentionBatch,
  type UsageRetentionBatchRequest,
  type UsageRetentionPort,
} from '@/modules/metering/usage-recording/application/retention/usage-retention';
import type { PrismaMeteringClient } from '@/modules/metering/usage-recording/infrastructure/prisma-metering.client';
import { queryRawRows } from '@/modules/persistence/persistence.module';
import { CONTROL_PLANE_TRANSACTION_OPTIONS } from '@/modules/persistence/public/prisma-transaction-options';

// The prune runs inside a SECURITY DEFINER function that computes its own
// 13-month cutoff: the runtime role holds no DELETE on usage_records (#298).
//
// The keyset stays `(created_at, request_id)` (ADR-0023). PostgreSQL picks the
// next cursor and checks it moved forward, because only it holds both halves of
// that order: microsecond instants, which a JavaScript Date rounds, and the
// collation of request IDs (#1253). The cursor travels as UTC text so nothing
// rounds it on the way back.
//
// `orphaned` removes the attempts that the unresolved gauge leaves out only
// because of a usage row in this batch, by the gauge's own rule
// (UNRESOLVED_DISPATCH_ATTEMPTS_SQL, #891). Deletes made inside the function
// are not visible to the statement that calls it, so the join still reads
// `error_code` from the deleted usage rows. This has to stay one statement.
export const USAGE_RETENTION_BATCH_SQL = `
  WITH pruned AS (
    SELECT created_at, request_id
    FROM public.prune_expired_usage_records($1, $2::text::timestamptz, $3)
  ),
  orphaned AS (
    DELETE FROM dispatch_attempts AS attempt
    USING pruned
    JOIN usage_records AS usage ON usage.request_id = pruned.request_id
    WHERE attempt.request_id = pruned.request_id
      AND (attempt.outcome IS NULL OR attempt.outcome = 'outcome_unknown')
      AND usage.error_code IS DISTINCT FROM 'AI_SERVICE_TIMEOUT'
    RETURNING attempt.attempt_id
  )
  SELECT
    to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
      AS created_at,
    request_id,
    (count(*) OVER ())::int AS deleted,
    (SELECT count(*) FROM orphaned)::int AS dispatch_attempts_deleted,
    ($2::text IS NULL
      OR (pruned.created_at, request_id) > ($2::text::timestamptz, $3::text))
      AS advanced
  FROM pruned
  ORDER BY pruned.created_at DESC, request_id DESC
  LIMIT 1
`;

// Undelivered responses prune through their own SECURITY DEFINER function
// (migration 0099): the runtime role holds no DELETE on the append-only
// table, exactly as for usage_records.
export const UNDELIVERED_RETENTION_BATCH_SQL = `
  WITH pruned AS (
    SELECT created_at, request_id
    FROM public.prune_expired_undelivered_responses($1, $2::text::timestamptz, $3)
  )
  SELECT
    to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
      AS created_at,
    request_id,
    (count(*) OVER ())::int AS deleted,
    ($2::text IS NULL
      OR (pruned.created_at, request_id) > ($2::text::timestamptz, $3::text))
      AS advanced
  FROM pruned
  ORDER BY pruned.created_at DESC, request_id DESC
  LIMIT 1
`;

export const DISPATCH_ATTEMPT_RETENTION_BATCH_SQL = `
  WITH candidates AS (
    SELECT attempt_id
    FROM dispatch_attempts
    WHERE created_at < $1
    ORDER BY created_at, attempt_id
    LIMIT $2
    FOR UPDATE SKIP LOCKED
  )
  DELETE FROM dispatch_attempts AS attempt
  USING candidates
  WHERE attempt.attempt_id = candidates.attempt_id
  RETURNING attempt.attempt_id
`;

const USAGE_RETENTION_PREVIEW_SQL = `
  SELECT
    (SELECT count(*)::text FROM usage_records WHERE created_at < $1) AS usage_records,
    (SELECT count(*)::text
     FROM dispatch_attempts AS attempt
     WHERE attempt.created_at < $1
       OR ((attempt.outcome IS NULL OR attempt.outcome = 'outcome_unknown')
         AND EXISTS (
           SELECT 1
           FROM usage_records AS usage
           WHERE usage.request_id = attempt.request_id
             AND usage.created_at < $1
             AND usage.error_code IS DISTINCT FROM 'AI_SERVICE_TIMEOUT'
         ))) AS dispatch_attempts,
    (SELECT count(*)::text FROM undelivered_responses WHERE created_at < $1) AS undelivered_responses
`;

interface UsageRetentionRow {
  readonly created_at: string;
  readonly request_id: string;
  readonly deleted: number;
  /** Absent for undelivered responses, which no attempt depends on. */
  readonly dispatch_attempts_deleted?: number;
  readonly advanced: boolean;
}

interface DispatchAttemptRetentionRow {
  readonly attempt_id: string;
}

interface UsageRetentionPreviewRow {
  readonly usage_records: string;
  readonly dispatch_attempts: string;
  readonly undelivered_responses: string;
}

function countValue(value: string): number {
  const count = Number(value);
  if (!isUsableCount(count)) {
    throw internalError('usage retention count is invalid');
  }
  return count;
}

export class PostgresUsageRetentionRepository implements UsageRetentionPort {
  constructor(
    private readonly client: PrismaMeteringClient,
    /** Composed by the caller: billing is read only through its port. */
    private readonly billingIdentities?: BillingIdentityReader,
  ) {}

  async pruneBatch(
    request: UsageRetentionBatchRequest,
  ): Promise<UsageRetentionBatch> {
    return this.pruneBatchWithSql(USAGE_RETENTION_BATCH_SQL, request);
  }

  async pruneUndeliveredBatch(
    request: UsageRetentionBatchRequest,
  ): Promise<UsageRetentionBatch> {
    return this.pruneBatchWithSql(UNDELIVERED_RETENTION_BATCH_SQL, request);
  }

  private async pruneBatchWithSql(
    sql: string,
    request: UsageRetentionBatchRequest,
  ): Promise<UsageRetentionBatch> {
    return this.client.transaction(async (transaction) => {
      // arch-check: fixed query uses bound cursor and batch values
      const values = [
        request.batchSize,
        request.after?.createdAt ?? null,
        request.after?.requestId ?? null,
      ];
      const rows =
        sql === USAGE_RETENTION_BATCH_SQL
          ? await queryRawRows<UsageRetentionRow>(transaction, sql, values, {
              created_at: 'pg/text@1',
              request_id: 'pg/text@1',
              deleted: 'pg/int4@1',
              dispatch_attempts_deleted: 'pg/int4@1',
              advanced: 'pg/bool@1',
            })
          : await queryRawRows<UsageRetentionRow>(transaction, sql, values, {
              created_at: 'pg/text@1',
              request_id: 'pg/text@1',
              deleted: 'pg/int4@1',
              advanced: 'pg/bool@1',
            });
      const last = rows[0];
      if (last === undefined) return { deleted: 0 };
      // Thrown inside the transaction, so a batch that did not move forward
      // rolls back instead of committing deletes the run would not report.
      if (!last.advanced) {
        throw internalError('usage retention cursor did not advance');
      }
      return {
        deleted: last.deleted,
        ...(last.dispatch_attempts_deleted === undefined
          ? {}
          : { dispatchAttemptsDeleted: last.dispatch_attempts_deleted }),
        nextCursor: { createdAt: last.created_at, requestId: last.request_id },
      };
    }, CONTROL_PLANE_TRANSACTION_OPTIONS);
  }

  async pruneDispatchAttempts(
    cutoff: Date,
    batchSize: number,
  ): Promise<number> {
    const rows = await queryRawRows<DispatchAttemptRetentionRow>(
      this.client,
      DISPATCH_ATTEMPT_RETENTION_BATCH_SQL,
      [cutoff, batchSize],
      { attempt_id: 'pg/text@1' },
    );
    return rows.length;
  }

  async previewPrune(cutoff: Date): Promise<{
    readonly usageRecords: number;
    readonly dispatchAttempts: number;
    readonly undeliveredResponses: number;
  }> {
    const rows = await queryRawRows<UsageRetentionPreviewRow>(
      this.client,
      USAGE_RETENTION_PREVIEW_SQL,
      [cutoff],
      {
        usage_records: 'pg/text@1',
        dispatch_attempts: 'pg/text@1',
        undelivered_responses: 'pg/text@1',
      },
    );
    const row = rows[0];
    if (row === undefined)
      throw internalError('usage retention preview is empty');
    return {
      usageRecords: countValue(row.usage_records),
      dispatchAttempts: countValue(row.dispatch_attempts),
      undeliveredResponses: countValue(row.undelivered_responses),
    };
  }

  async readBillingIdentities(): Promise<BillingIdentities> {
    // The billing feature owns these tables and their SQL (#2440); this
    // feature only consumes its typed port, never its infrastructure.
    if (this.billingIdentities === undefined) {
      throw internalError('billing identity reader is not configured');
    }
    return this.billingIdentities.read();
  }

  async close(): Promise<void> {
    await this.client.close();
  }
}
