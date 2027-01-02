import { AppError } from '@/common/errors/app-error';
import { isRecord } from '@/common/is-record';
import type {
  CompleteIdempotencyInput,
  CompletedIdempotencyReplay,
  HasCompletedIdempotencyMatchInput,
  IdempotencyAttemptInput,
  IdempotencyRepositoryPort,
  IdempotencyReservation,
  ReserveIdempotencyInput,
} from '@/modules/idempotency/application/idempotency-repository.port';
import {
  type PostgresJsonValue,
  type PostgresRawParameter,
  type PostgresRawValue,
  type PrismaClient,
  type PrismaTransactionClient,
  type RawRowCodecs,
  executeRaw,
  isRowlessWrite,
  organizationTransaction,
  param,
  queryRawRows,
} from '@/modules/persistence/persistence.module';

type IdempotencyQueryRow = Record<string, PostgresRawValue> &
  (
    | { readonly request_id: string }
    | {
        readonly request_fingerprint: string;
        readonly state: string;
        readonly request_id: string;
        readonly response_status: number | null;
        readonly response_body: PostgresJsonValue | null;
      }
    | {
        readonly request_id: string;
        readonly state: string;
        readonly response_status: number | null;
        readonly response_body: PostgresJsonValue | null;
      }
  );

type IdempotencyQuery = (
  text: string,
  values: readonly PostgresRawParameter[],
  returnsRow?: RawRowCodecs,
) => Promise<readonly IdempotencyQueryRow[]>;

const REQUEST_ID_CODECS: RawRowCodecs = { request_id: 'pg/text@1' };
const RESERVATION_CODECS: RawRowCodecs = {
  request_fingerprint: 'pg/text@1',
  state: 'pg/text@1',
  request_id: 'pg/text@1',
  response_status: { codecId: 'pg/int4@1', nullable: true },
  response_body: { codecId: 'pg/jsonb@1', nullable: true },
};
const COMPLETED_REPLAY_CODECS: RawRowCodecs = {
  request_id: 'pg/text@1',
  state: 'pg/text@1',
  response_status: { codecId: 'pg/int4@1', nullable: true },
  response_body: { codecId: 'pg/jsonb@1', nullable: true },
};

/**
 * The Organization predicate serves an Organization-scoped key and an Account
 * Idempotency Scope, whose Organization is null, in one statement. It is spelt
 * as an `OR` rather than `IS NOT DISTINCT FROM` because the driver plans each
 * call with its parameters bound, and the planner folds this form to either
 * `= $1` or `IS NULL`, both index conditions; `IS NOT DISTINCT FROM` is only
 * ever a filter over every Organization's rows for the key.
 */
const ORGANIZATION_MATCHES =
  '(organization_id = $1 OR ($1::text IS NULL AND organization_id IS NULL))';

export const IDEMPOTENCY_INSERT_SQL = `
  INSERT INTO idempotency_records (
    organization_id,
    operation,
    actor_scope,
    idempotency_key,
    request_fingerprint,
    state,
    request_id,
    expires_at,
    end_user_id
  )
  VALUES ($1, $2, $3, $4, decode($5, 'hex'), 'pending', $6, $7, $8)
  ON CONFLICT (organization_id, operation, actor_scope, idempotency_key) DO NOTHING
  RETURNING request_id
`;

const CLAIM_SQL = `
  UPDATE idempotency_records
  SET request_fingerprint = decode($5, 'hex'),
      state = 'pending',
      request_id = $6,
      response_status = NULL,
      response_body = NULL,
      metering_evidence = NULL,
      created_at = now(),
      completed_at = NULL,
      expires_at = $7,
      end_user_id = $8
  WHERE ${ORGANIZATION_MATCHES}
    AND operation = $2
    AND actor_scope = $3
    AND idempotency_key = $4
    AND (
      expires_at <= now()
      OR (state = 'failed' AND request_fingerprint = decode($5, 'hex'))
    )
  RETURNING request_id
`;

export const IDEMPOTENCY_RESERVATION_READ_SQL = `
  SELECT
    encode(request_fingerprint, 'hex') AS request_fingerprint,
    state,
    request_id,
    response_status,
    response_body
  FROM idempotency_records
  WHERE ${ORGANIZATION_MATCHES}
    AND operation = $2
    AND actor_scope = $3
    AND idempotency_key = $4
  LIMIT 1
`;

export const IDEMPOTENCY_COMPLETED_REPLAY_SQL = `
  SELECT request_id, state, response_status, response_body
  FROM idempotency_records
  WHERE ${ORGANIZATION_MATCHES}
    AND operation = $2
    AND actor_scope = $3
    AND idempotency_key = $4
    AND request_fingerprint = decode($5, 'hex')
    AND state = 'completed'
    AND expires_at > now()
  LIMIT 1
`;

const COMPLETE_SQL = `
  UPDATE idempotency_records
  SET state = 'completed',
      response_status = $6,
      response_body = $7,
      metering_evidence = $8,
      completed_at = now()
  WHERE ${ORGANIZATION_MATCHES}
    AND operation = $2
    AND actor_scope = $3
    AND idempotency_key = $4
    AND request_id = $5
    AND state = 'pending'
  RETURNING request_id
`;

const REPLACE_RESPONSE_BODY_SQL = `
  UPDATE idempotency_records
  SET response_body = $1
  WHERE organization_id = $2
    AND operation = $3
    AND actor_scope = $4
    AND idempotency_key = $5
    AND response_body IS DISTINCT FROM $1::jsonb
`;

const FAILED_SQL = `
  UPDATE idempotency_records
  SET state = 'failed',
      response_status = NULL,
      response_body = NULL,
      metering_evidence = NULL,
      completed_at = NULL
  WHERE ${ORGANIZATION_MATCHES}
    AND operation = $2
    AND actor_scope = $3
    AND idempotency_key = $4
    AND request_id = $5
    AND state = 'pending'
  RETURNING request_id
`;

const DELETE_SQL = `
  DELETE FROM idempotency_records
  WHERE ${ORGANIZATION_MATCHES}
    AND operation = $2
    AND actor_scope = $3
    AND idempotency_key = $4
    AND request_id = $5
    AND state = 'pending'
  RETURNING request_id
`;

export const IDEMPOTENCY_RETENTION_CLEANUP_SQL = `
  WITH expired AS MATERIALIZED (
    SELECT ctid
    FROM idempotency_records
    WHERE expires_at <= COALESCE($1::timestamptz, now())
    ORDER BY expires_at
    LIMIT $2
    FOR UPDATE SKIP LOCKED
  )
  DELETE FROM idempotency_records AS record
  USING expired
  WHERE record.ctid = expired.ctid
  RETURNING record.request_id
`;
export const IDEMPOTENCY_RETENTION_BATCH_SIZE = 500;
function repositoryError(message: string, cause?: unknown): AppError {
  return new AppError({
    code: 'INTERNAL_ERROR',
    message,
    retryable: false,
    ...(cause === undefined ? {} : { cause }),
  });
}

function requestIdFrom(row: unknown): string {
  if (
    !isRecord(row) ||
    typeof row['request_id'] !== 'string' ||
    row['request_id'].length === 0
  ) {
    throw repositoryError('Idempotency record is malformed');
  }
  return row['request_id'];
}

function requireMutationResult(
  rows: readonly unknown[],
  message: string,
): void {
  if (rows.length === 0) {
    throw repositoryError(message);
  }
  requestIdFrom(rows[0]);
}

function reservationFromRow(row: unknown): IdempotencyReservation {
  if (!isRecord(row)) {
    throw repositoryError('Idempotency record is malformed');
  }

  if (
    typeof row['request_id'] !== 'string' ||
    row['request_id'].length === 0 ||
    !('response_status' in row) ||
    !('response_body' in row)
  ) {
    throw repositoryError('Idempotency record is malformed');
  }

  const state = row['state'];
  if (state === 'pending') {
    if (row['response_status'] !== null || row['response_body'] !== null) {
      throw repositoryError('Idempotency record is malformed');
    }
    return { kind: 'conflict', reason: 'pending' };
  }
  if (state === 'failed') {
    if (row['response_status'] !== null || row['response_body'] !== null) {
      throw repositoryError('Idempotency record is malformed');
    }
    return { kind: 'conflict', reason: 'pending' };
  }
  if (
    state !== 'completed' ||
    typeof row['response_status'] !== 'number' ||
    !Number.isInteger(row['response_status']) ||
    row['response_body'] === null
  ) {
    throw repositoryError('Idempotency record is malformed');
  }
  return {
    kind: 'replay',
    responseStatus: row['response_status'],
    responseBody: row['response_body'],
  };
}

export class PostgresIdempotencyRepository
  implements IdempotencyRepositoryPort
{
  constructor(private readonly client: PrismaClient) {}

  /**
   * An Organization-scoped key runs in the Organization transaction seam
   * (#785, ADR-0109). An Account Idempotency Scope has no Organization, so it
   * stays on the unscoped client until #80 gives it a named pre-tenant path.
   */
  private async scoped<T>(
    organizationId: string | null,
    run: (
      query: IdempotencyQuery,
      transaction: PrismaClient | PrismaTransactionClient,
    ) => Promise<T>,
  ): Promise<T> {
    const bind =
      (
        client: Pick<PrismaClient, 'raw' | 'query' | 'execute'>,
      ): IdempotencyQuery =>
      async (text, values, returnsRow) => {
        if (isRowlessWrite(text)) {
          await executeRaw(client, text, values);
          return [];
        }
        if (returnsRow === undefined) {
          throw repositoryError('Idempotency SQL row codecs are required');
        }
        return queryRawRows<IdempotencyQueryRow>(
          client,
          text,
          values,
          returnsRow,
        );
      };
    if (organizationId === null) {
      return run(bind(this.client), this.client);
    }
    return organizationTransaction(
      this.client,
      organizationId,
      async (transaction) => run(bind(transaction), transaction),
    );
  }

  async reserve(
    input: ReserveIdempotencyInput,
  ): Promise<IdempotencyReservation> {
    return this.scoped(input.organizationId, async (query) => {
      const inserted = await query(
        IDEMPOTENCY_INSERT_SQL,
        [
          input.organizationId,
          input.operation,
          input.actorScope ?? '',
          input.idempotencyKey,
          input.fingerprintHex,
          input.requestId,
          input.expiresAt,
          input.endUserId ?? null,
        ],
        REQUEST_ID_CODECS,
      );
      const insertedRow = inserted[0];
      if (insertedRow !== undefined) {
        return { kind: 'claimed', requestId: requestIdFrom(insertedRow) };
      }

      const claimed = await query(
        CLAIM_SQL,
        [
          input.organizationId,
          input.operation,
          input.actorScope ?? '',
          input.idempotencyKey,
          input.fingerprintHex,
          input.requestId,
          input.expiresAt,
          input.endUserId ?? null,
        ],
        REQUEST_ID_CODECS,
      );
      const claimedRow = claimed[0];
      if (claimedRow !== undefined) {
        return { kind: 'claimed', requestId: requestIdFrom(claimedRow) };
      }

      const existing = await query(
        IDEMPOTENCY_RESERVATION_READ_SQL,
        [
          input.organizationId,
          input.operation,
          input.actorScope ?? '',
          input.idempotencyKey,
        ],
        RESERVATION_CODECS,
      );
      const existingRow = existing[0];
      if (existingRow === undefined) {
        throw repositoryError(
          'Idempotency record disappeared during reservation',
        );
      }
      if (!isRecord(existingRow)) {
        throw repositoryError('Idempotency record is malformed');
      }
      if (typeof existingRow.request_fingerprint !== 'string') {
        throw repositoryError('Idempotency record is malformed');
      }
      if (existingRow.request_fingerprint !== input.fingerprintHex) {
        return { kind: 'conflict', reason: 'fingerprint' };
      }
      return reservationFromRow(existingRow);
    });
  }

  async findCompletedMatch(
    input: HasCompletedIdempotencyMatchInput,
  ): Promise<CompletedIdempotencyReplay | undefined> {
    const rows = await this.scoped(input.organizationId, async (query) =>
      query(
        IDEMPOTENCY_COMPLETED_REPLAY_SQL,
        [
          input.organizationId,
          input.operation,
          input.actorScope ?? '',
          input.idempotencyKey,
          input.fingerprintHex,
        ],
        COMPLETED_REPLAY_CODECS,
      ),
    );
    const row = rows[0];
    if (row === undefined) return undefined;
    const reservation = reservationFromRow(row);
    if (reservation.kind !== 'replay') {
      throw repositoryError('Completed idempotency record is malformed');
    }
    return {
      responseStatus: reservation.responseStatus,
      responseBody: reservation.responseBody,
    };
  }

  async complete(input: CompleteIdempotencyInput): Promise<unknown> {
    return this.scoped(input.organizationId, async (query, transaction) => {
      const rows = await query(
        COMPLETE_SQL,
        [
          input.organizationId,
          input.operation,
          input.actorScope ?? '',
          input.idempotencyKey,
          input.requestId,
          input.responseStatus,
          param(input.responseBody, { codecId: 'pg/jsonb@1' }),
          param(input.meteringEvidence ?? null, { codecId: 'pg/jsonb@1' }),
        ],
        REQUEST_ID_CODECS,
      );
      if (rows.length > 0) {
        requestIdFrom(rows[0]);
        // Same transaction (#2411, ADR-0254 decision 18): when the feature
        // write throws, the completion above rolls back with it.
        const replacement = await input.inCompletionTransaction?.(
          transaction,
          input.requestId,
        );
        if (replacement !== undefined) {
          await query(REPLACE_RESPONSE_BODY_SQL, [
            param(replacement, { codecId: 'pg/jsonb@1' }),
            input.organizationId,
            input.operation,
            input.actorScope ?? '',
            input.idempotencyKey,
          ]);
        }
        return replacement;
      }
      // Zero rows updated: an earlier attempt may have committed before its
      // response was lost (ADR-0256). Read the row back in this transaction:
      // completed by this request means success; anything else is not ours.
      // The stored body is returned so the first response equals a replay,
      // but only for a completion with a side record: its stored body is what
      // that write produced. Without one the caller's result is returned
      // unchanged, so an unrelated operation keeps its in-memory shape
      // instead of a JSON-round-tripped copy of the stored body.
      const existing = await query(
        IDEMPOTENCY_RESERVATION_READ_SQL,
        [
          input.organizationId,
          input.operation,
          input.actorScope ?? '',
          input.idempotencyKey,
        ],
        RESERVATION_CODECS,
      );
      const row = existing[0];
      if (
        row?.['state'] === 'completed' &&
        row['request_id'] === input.requestId
      ) {
        return input.inCompletionTransaction === undefined
          ? undefined
          : row['response_body'];
      }
      throw repositoryError('Idempotency record was not completed');
    });
  }

  async markFailed(input: IdempotencyAttemptInput): Promise<void> {
    const rows = await this.scoped(input.organizationId, async (query) =>
      query(
        FAILED_SQL,
        [
          input.organizationId,
          input.operation,
          input.actorScope ?? '',
          input.idempotencyKey,
          input.requestId,
        ],
        REQUEST_ID_CODECS,
      ),
    );
    requireMutationResult(rows, 'Idempotency record was not marked failed');
  }

  async delete(input: IdempotencyAttemptInput): Promise<void> {
    const rows = await this.scoped(input.organizationId, async (query) =>
      query(
        DELETE_SQL,
        [
          input.organizationId,
          input.operation,
          input.actorScope ?? '',
          input.idempotencyKey,
          input.requestId,
        ],
        REQUEST_ID_CODECS,
      ),
    );
    requireMutationResult(rows, 'Idempotency record was not deleted');
  }

  /** Fleet-wide retention sweep: it spans Organizations, so it stays off the seam. */
  async cleanupExpired(
    cutoff?: Date,
    batchSize = IDEMPOTENCY_RETENTION_BATCH_SIZE,
  ): Promise<number> {
    const rows = await this.scoped(null, async (query) =>
      query(
        IDEMPOTENCY_RETENTION_CLEANUP_SQL,
        [cutoff ?? null, batchSize],
        REQUEST_ID_CODECS,
      ),
    );
    return rows.length;
  }
}
