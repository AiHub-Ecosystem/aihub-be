import { isUsableCount } from '@/common/counts/is-usable-count';
import { internalError } from '@/common/errors/app-error';
import { isRecord } from '@/common/is-record';
import { asDateOrIso } from '@/common/postgres/row-readers';
import {
  type UsageRetentionBatch,
  type UsageRetentionBatchRequest,
  type UsageRetentionCursor,
  type UsageRetentionPort,
  compareUsageRetentionCursor,
} from '@/modules/metering/usage-recording/application/retention/usage-retention';
import type { PrismaMeteringClient } from '@/modules/metering/usage-recording/infrastructure/prisma-metering.client';
import { CONTROL_PLANE_TRANSACTION_OPTIONS } from '@/modules/persistence/public/prisma-transaction-options';

// The prune runs inside a SECURITY DEFINER function that computes its own
// 13-month cutoff: the runtime role holds no DELETE on usage_records (#298).
export const USAGE_RETENTION_BATCH_SQL = `
  SELECT created_at, request_id
  FROM public.prune_expired_usage_records($1, $2, $3)
`;

// Undelivered responses prune through their own SECURITY DEFINER function
// (migration 0099): the runtime role holds no DELETE on the append-only
// table, exactly as for usage_records.
export const UNDELIVERED_RETENTION_BATCH_SQL = `
  SELECT created_at, request_id
  FROM public.prune_expired_undelivered_responses($1, $2, $3)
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
    (SELECT count(*)::text FROM dispatch_attempts WHERE created_at < $1) AS dispatch_attempts,
    (SELECT count(*)::text FROM undelivered_responses WHERE created_at < $1) AS undelivered_responses
`;

const BILLING_IDENTITIES_CLOSURES_SQL = `
  SELECT organization_id, to_char(billing_month, 'YYYY-MM') AS month, operation,
         total_requests
  FROM billing_month_closures
  ORDER BY organization_id, billing_month, operation
`;

const BILLING_IDENTITIES_ADJUSTMENTS_SQL = `
  SELECT id, organization_id, to_char(billing_month, 'YYYY-MM') AS month
  FROM billing_adjustments
  ORDER BY organization_id, billing_month, id
`;

function cursorFromRow(value: unknown): UsageRetentionCursor {
  if (!isRecord(value) || typeof value['request_id'] !== 'string') {
    throw internalError('usage retention row is invalid');
  }
  const createdAt = asDateOrIso(value['created_at']);
  if (createdAt === undefined || value['request_id'].length === 0) {
    throw internalError('usage retention row is invalid');
  }
  return { createdAt, requestId: value['request_id'] };
}

interface UsageRetentionRow {
  readonly created_at: Date;
  readonly request_id: string;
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
  constructor(private readonly client: PrismaMeteringClient) {}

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
    return this.client.$transaction(async (transaction) => {
      // arch-check: fixed query uses bound cursor and batch values
      const rows = await transaction.$queryRawUnsafe<
        readonly UsageRetentionRow[]
      >(
        sql,
        request.batchSize,
        request.after?.createdAt ?? null,
        request.after?.requestId ?? null,
      );
      const cursors = rows.map(cursorFromRow).sort(compareUsageRetentionCursor);
      const nextCursor = cursors[cursors.length - 1];
      return nextCursor === undefined
        ? { deleted: 0 }
        : { deleted: cursors.length, nextCursor };
    }, CONTROL_PLANE_TRANSACTION_OPTIONS);
  }

  async pruneDispatchAttempts(
    cutoff: Date,
    batchSize: number,
  ): Promise<number> {
    const rows = await this.client.$queryRawUnsafe<
      readonly DispatchAttemptRetentionRow[]
    >(DISPATCH_ATTEMPT_RETENTION_BATCH_SQL, cutoff, batchSize);
    return rows.length;
  }

  async previewPrune(cutoff: Date): Promise<{
    readonly usageRecords: number;
    readonly dispatchAttempts: number;
    readonly undeliveredResponses: number;
  }> {
    const rows = await this.client.$queryRawUnsafe<
      readonly UsageRetentionPreviewRow[]
    >(USAGE_RETENTION_PREVIEW_SQL, cutoff);
    const row = rows[0];
    if (row === undefined)
      throw internalError('usage retention preview is empty');
    return {
      usageRecords: countValue(row.usage_records),
      dispatchAttempts: countValue(row.dispatch_attempts),
      undeliveredResponses: countValue(row.undelivered_responses),
    };
  }

  async readBillingIdentities(): Promise<{
    readonly closures: readonly {
      readonly organizationId: string;
      readonly month: string;
      readonly operation: string;
      readonly totalRequests: number;
    }[];
    readonly adjustments: readonly {
      readonly id: string;
      readonly organizationId: string;
      readonly month: string;
    }[];
  }> {
    const read = (value: unknown, field: string): string => {
      if (!isRecord(value) || typeof value[field] !== 'string') {
        throw internalError('billing identity row is invalid');
      }
      return value[field];
    };
    const closures = await this.client.$queryRawUnsafe<readonly unknown[]>(
      BILLING_IDENTITIES_CLOSURES_SQL,
    );
    const adjustments = await this.client.$queryRawUnsafe<readonly unknown[]>(
      BILLING_IDENTITIES_ADJUSTMENTS_SQL,
    );
    return {
      closures: closures.map((row) => ({
        organizationId: read(row, 'organization_id'),
        month: read(row, 'month'),
        operation: read(row, 'operation'),
        totalRequests: Number(read(row, 'total_requests')),
      })),
      adjustments: adjustments.map((row) => ({
        id: read(row, 'id'),
        organizationId: read(row, 'organization_id'),
        month: read(row, 'month'),
      })),
    };
  }

  async close(): Promise<void> {
    await this.client.close?.();
  }
}
