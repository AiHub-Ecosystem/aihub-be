import { internalError } from '@/common/errors/app-error';
import { isRecord } from '@/common/is-record';
import { canonicalJson } from '@/common/serialization/canonical-json';
import { quotaKeyForMonth } from '@/modules/metering/public/quota-counter';
import { QUOTA_TTL_SECONDS } from '@/modules/metering/quota/infrastructure/redis-quota-counter';
import { RAISE_ONLY_SCRIPT } from '@/modules/metering/quota/infrastructure/redis-quota-reconciliation.counter';
import {
  type PrismaClient,
  type RawRowCodecs,
  executeRaw,
  queryRawRows,
} from '@/modules/persistence/persistence.module';

import type { RestoreApplyStep } from './restore-apply-plan';
import type {
  RestoreBillingAdjustment,
  RestoreBillingClosure,
} from './restore-baseline';
import { nullableRawValue, rawValue } from './restore-postgres-codecs';
import {
  type RestoreRedisClient,
  readCounterOrNull,
} from './restore-redis-evidence';

const SANDBOX_INSERT_SQL = `
  INSERT INTO sandbox_dispatch_reservations
    (request_id, organization_id, api_key_id, month_start, pool, status)
  VALUES ($1, $2, $3, $4::date, $5, 'reserved')
  ON CONFLICT (request_id) DO NOTHING
  RETURNING request_id
`;

const SANDBOX_BY_REQUEST_SQL = `
  SELECT organization_id, api_key_id,
         to_char(month_start, 'YYYY-MM-DD') AS month_start, pool, status
  FROM sandbox_dispatch_reservations
  WHERE request_id = $1
`;

const CLOSURE_INSERT_SQL = `
  INSERT INTO billing_month_closures
    (organization_id, billing_month, operation, billable_requests,
     adjustment_requests, total_requests, closed_by, actor_source, closed_at)
  VALUES ($1, $2::date, $3, $4, $5, $6, $7, $8, $9::timestamptz)
  ON CONFLICT (organization_id, billing_month, operation) DO NOTHING
  RETURNING organization_id
`;

const ADJUSTMENT_INSERT_SQL = `
  INSERT INTO billing_adjustments
    (id, organization_id, billing_month, operation, requests, reason,
     corrects, actor, actor_source, created_at)
  VALUES ($1, $2, $3::date, $4, $5, $6, $7::jsonb, $8, $9, $10::timestamptz)
  ON CONFLICT (id) DO NOTHING
  RETURNING id
`;

const CLOSURES_FOR_MONTH_SQL = `
  SELECT organization_id, to_char(billing_month, 'YYYY-MM') AS month, operation,
         billable_requests, adjustment_requests, total_requests, closed_by,
         actor_source, closed_at
  FROM billing_month_closures
  WHERE organization_id = $1 AND billing_month = $2::date AND operation = $3
`;

const ADJUSTMENT_BY_ID_SQL = `
  SELECT id, organization_id, to_char(billing_month, 'YYYY-MM') AS month,
         operation, requests, reason, corrects, actor, actor_source, created_at
  FROM billing_adjustments
  WHERE id = $1
`;

/** The same advisory lock `billing:statement` takes before it closes a month. */
const BILLING_MONTH_LOCK_SQL =
  'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))';

const REQUEST_ID_CODECS: RawRowCodecs = { request_id: rawValue('text') };
const SANDBOX_BY_REQUEST_CODECS: RawRowCodecs = {
  organization_id: rawValue('text'),
  api_key_id: nullableRawValue('text'),
  month_start: rawValue('text'),
  pool: rawValue('text'),
  status: rawValue('text'),
};
const CLOSURES_FOR_MONTH_CODECS: RawRowCodecs = {
  organization_id: rawValue('text'),
  month: rawValue('text'),
  operation: rawValue('text'),
  billable_requests: rawValue('integer'),
  adjustment_requests: rawValue('integer'),
  total_requests: rawValue('integer'),
  closed_by: rawValue('text'),
  actor_source: rawValue('text'),
  closed_at: rawValue('timestamp with time zone'),
};
const ADJUSTMENT_BY_ID_CODECS: RawRowCodecs = {
  id: rawValue('text'),
  organization_id: rawValue('text'),
  month: rawValue('text'),
  operation: rawValue('text'),
  requests: rawValue('integer'),
  reason: rawValue('text'),
  corrects: rawValue('jsonb'),
  actor: rawValue('text'),
  actor_source: rawValue('text'),
  created_at: rawValue('timestamp with time zone'),
};

function billingMonthLockKey(organizationId: string, month: string): string {
  return `${organizationId}:billing-month:${month}`;
}

export interface RestoreApplyStepStores {
  readonly database: PrismaClient;
  readonly redis: RestoreRedisClient;
}

/** A conflicting row: recovery stops and the step stays retryable. */
export class RestoreConflictError extends Error {
  constructor(readonly kind: RestoreApplyStep['kind']) {
    super(`${kind} conflicts with a row written after the restore`);
    this.name = 'RestoreConflictError';
  }
}

/**
 * Performs one ordered step with an idempotent effect (#2440, ADR-0275): a
 * retry can re-run it safely if the current-state comparison finds it missing.
 */
export async function performRestoreApplyStep(
  step: RestoreApplyStep,
  stores: RestoreApplyStepStores,
): Promise<Record<string, unknown>> {
  const { database, redis } = stores;
  if (step.kind === 'quota') {
    const current = await readCounterOrNull(
      redis,
      step.organizationId,
      step.month,
    );
    if (current !== null && current > step.count) {
      return {
        kind: step.kind,
        organization_id: step.organizationId,
        month: step.month,
        outcome: 'preserved',
        current,
      };
    }
    if (current === step.count) {
      return {
        kind: step.kind,
        organization_id: step.organizationId,
        month: step.month,
        outcome: 'already_set',
      };
    }
    // One compare-and-set script: a counter incremented between the read above
    // and this write is never lowered (ADR-0265).
    const written = await redis.eval(
      RAISE_ONLY_SCRIPT,
      1,
      quotaKeyForMonth(step.organizationId, step.month),
      String(step.count),
      String(QUOTA_TTL_SECONDS),
    );
    if (written === 0) {
      return {
        kind: step.kind,
        organization_id: step.organizationId,
        month: step.month,
        outcome: 'preserved',
        current: await readCounterOrNull(
          redis,
          step.organizationId,
          step.month,
        ),
      };
    }
    return {
      kind: step.kind,
      organization_id: step.organizationId,
      month: step.month,
      outcome: 'raised',
      from: current,
      to: step.count,
    };
  }

  if (step.kind === 'sandbox_reservation') {
    if (step.reservation.apiKeyId === undefined) {
      throw new RestoreConflictError('sandbox_reservation');
    }
    const rows = await queryRawRows(
      database,
      SANDBOX_INSERT_SQL,
      [
        step.reservation.requestId,
        step.reservation.organizationId,
        step.reservation.apiKeyId,
        step.reservation.monthStart,
        step.reservation.pool,
      ],
      REQUEST_ID_CODECS,
    );
    if (rows.length === 0) {
      // The request id already exists. It is only idempotent when that row is
      // the same reservation, status included; another Organization, month,
      // pool or a released unit is a conflict that is never overwritten.
      const existing = await queryRawRows(
        database,
        SANDBOX_BY_REQUEST_SQL,
        [step.reservation.requestId],
        SANDBOX_BY_REQUEST_CODECS,
      );
      const stored = existing[0];
      if (
        !isRecord(stored) ||
        storedField(stored, 'organization_id') !==
          step.reservation.organizationId ||
        stored['api_key_id'] !== step.reservation.apiKeyId ||
        storedField(stored, 'month_start') !== step.reservation.monthStart ||
        storedField(stored, 'pool') !== step.reservation.pool ||
        storedField(stored, 'status') !== 'reserved'
      ) {
        throw new RestoreConflictError('sandbox_reservation');
      }
    }
    return {
      kind: step.kind,
      request_id: step.reservation.requestId,
      outcome: rows.length > 0 ? 'reinserted' : 'already_present',
    };
  }

  if (step.kind === 'idempotency_failed') {
    // Never touches an unexpired or completed row: only an expired `pending`
    // one with exactly the baseline expiry becomes a failed tombstone, and no
    // response is stored.
    const rows = await queryRawRows(
      database,
      `UPDATE idempotency_records
       SET state = 'failed', response_status = NULL, response_body = NULL,
           metering_evidence = NULL, completed_at = NULL
       WHERE COALESCE(organization_id, '') = $1 AND operation = $2
         AND actor_scope = $3
         AND encode(sha256(convert_to(idempotency_key, 'UTF8')), 'hex') = $4
         AND state = 'pending' AND expires_at = $5
       RETURNING request_id`,
      [
        step.record.organizationId,
        step.record.operation,
        step.record.actorScope,
        step.record.keySha256,
        new Date(step.record.expiresAt),
      ],
      REQUEST_ID_CODECS,
    );
    if (rows.length === 0) {
      // The row changed since the plan (another expiry, state or key): the
      // tombstone is not applied, and retrying after a re-read is safe.
      throw new RestoreConflictError('idempotency_failed');
    }
    return {
      kind: step.kind,
      operation: step.record.operation,
      outcome: 'marked_failed',
    };
  }

  return database.transaction(async (transaction) => {
    if (step.kind === 'billing_closure') {
      const closure = step.closure;
      await executeRaw(transaction, BILLING_MONTH_LOCK_SQL, [
        billingMonthLockKey(closure.organizationId, closure.month),
      ]);
      const existing = await queryRawRows(
        transaction,
        CLOSURES_FOR_MONTH_SQL,
        [closure.organizationId, `${closure.month}-01`, closure.operation],
        CLOSURES_FOR_MONTH_CODECS,
      );
      // Same Organization, month and operation already closed: idempotent, and
      // a different total is a conflict. Another operation's closure in the
      // month never blocks reinserting this missing one.
      if (existing.length > 0) {
        // Same Organization, month and operation: idempotent only when every
        // stored field matches the baseline. A different total, count or actor
        // is a month closed differently, which stops recovery.
        if (!sameClosure(existingClosure(existing[0]), closure)) {
          throw new RestoreConflictError('billing_closure');
        }
        return {
          kind: step.kind,
          organization_id: closure.organizationId,
          month: closure.month,
          operation: closure.operation,
          outcome: 'already_present',
        };
      }
      const rows = await queryRawRows(
        transaction,
        CLOSURE_INSERT_SQL,
        [
          closure.organizationId,
          `${closure.month}-01`,
          closure.operation,
          closure.billableRequests,
          closure.adjustmentRequests,
          closure.totalRequests,
          closure.closedBy,
          closure.actorSource,
          closure.closedAt,
        ],
        { organization_id: rawValue('text') },
      );
      return {
        kind: step.kind,
        organization_id: closure.organizationId,
        month: closure.month,
        operation: closure.operation,
        outcome: rows.length > 0 ? 'reinserted' : 'already_present',
      };
    }
    const adjustment = step.adjustment;
    await executeRaw(transaction, BILLING_MONTH_LOCK_SQL, [
      billingMonthLockKey(adjustment.organizationId, adjustment.month),
    ]);
    const existing = await queryRawRows(
      transaction,
      ADJUSTMENT_BY_ID_SQL,
      [adjustment.id],
      ADJUSTMENT_BY_ID_CODECS,
    );
    if (existing.length > 0) {
      // A reused ID is idempotent only when it holds the same adjustment.
      // Any difference is a conflict, as the normal adjustment path refuses.
      if (!sameAdjustment(existing[0], adjustment)) {
        throw new RestoreConflictError('billing_adjustment');
      }
      return { kind: step.kind, id: adjustment.id, outcome: 'already_present' };
    }
    const rows = await queryRawRows(
      transaction,
      ADJUSTMENT_INSERT_SQL,
      [
        adjustment.id,
        adjustment.organizationId,
        `${adjustment.month}-01`,
        adjustment.operation,
        adjustment.requests,
        adjustment.reason,
        JSON.stringify(adjustment.corrects),
        adjustment.actor,
        adjustment.actorSource,
        adjustment.createdAt,
      ],
      { id: rawValue('text') },
    );
    return {
      kind: step.kind,
      id: adjustment.id,
      outcome: rows.length > 0 ? 'reinserted' : 'already_present',
    };
  });
}

function sameAdjustment(
  stored: unknown,
  baseline: RestoreBillingAdjustment,
): boolean {
  return (
    storedField(stored, 'id') === baseline.id &&
    storedField(stored, 'organization_id') === baseline.organizationId &&
    storedField(stored, 'month') === baseline.month &&
    storedField(stored, 'operation') === baseline.operation &&
    storedCount(stored, 'requests') === baseline.requests &&
    storedField(stored, 'reason') === baseline.reason &&
    // `corrects` is jsonb, so the key order a row was written with is not
    // kept: compare canonically, as the normal adjustment reuse path does.
    canonicalJson(storedTarget(stored)) === canonicalJson(baseline.corrects) &&
    storedField(stored, 'actor') === baseline.actor &&
    storedField(stored, 'actor_source') === baseline.actorSource &&
    // pg returns a Date for timestamptz, so normalize before comparing.
    storedTimestamp(stored, 'created_at') ===
      new Date(baseline.createdAt).toISOString()
  );
}

/** The stored target, normalized to the shape the baseline reads. */
function storedTarget(value: unknown): unknown {
  if (!isRecord(value) || !('corrects' in value)) {
    throw internalError('billing adjustment field corrects is invalid');
  }
  const target = value['corrects'];
  if (isRecord(target)) {
    const requestIds = target['request_ids'];
    if (
      Array.isArray(requestIds) &&
      requestIds.every((id) => typeof id === 'string')
    ) {
      return { request_ids: requestIds };
    }
    const period = target['period'];
    if (
      isRecord(period) &&
      typeof period['from'] === 'string' &&
      typeof period['to'] === 'string'
    ) {
      return { period: { from: period['from'], to: period['to'] } };
    }
  }
  throw internalError('billing adjustment field corrects is invalid');
}

/** One closure row read with narrow field checks, never a broad cast. */
interface StoredClosure {
  readonly organizationId: string;
  readonly month: string;
  readonly operation: string;
  readonly billableRequests: number;
  readonly adjustmentRequests: number;
  readonly totalRequests: number;
  readonly closedBy: string;
  readonly actorSource: string;
  readonly closedAt: string;
}

function storedField(value: unknown, field: string): string {
  if (!isRecord(value) || typeof value[field] !== 'string') {
    throw internalError(`billing closure field ${field} is invalid`);
  }
  return value[field];
}

function storedCount(value: unknown, field: string): number {
  const raw = isRecord(value) ? value[field] : undefined;
  const parsed =
    typeof raw === 'bigint'
      ? Number(raw)
      : typeof raw === 'number'
        ? raw
        : Number.NaN;
  if (!Number.isSafeInteger(parsed)) {
    throw internalError(`billing closure field ${field} is invalid`);
  }
  return parsed;
}

function existingClosure(value: unknown): StoredClosure {
  return {
    organizationId: storedField(value, 'organization_id'),
    month: storedField(value, 'month'),
    operation: storedField(value, 'operation'),
    billableRequests: storedCount(value, 'billable_requests'),
    adjustmentRequests: storedCount(value, 'adjustment_requests'),
    totalRequests: storedCount(value, 'total_requests'),
    closedBy: storedField(value, 'closed_by'),
    actorSource: storedField(value, 'actor_source'),
    closedAt: storedTimestamp(value, 'closed_at'),
  };
}

function sameClosure(
  stored: StoredClosure,
  baseline: RestoreBillingClosure,
): boolean {
  return (
    stored.organizationId === baseline.organizationId &&
    stored.month === baseline.month &&
    stored.operation === baseline.operation &&
    stored.billableRequests === baseline.billableRequests &&
    stored.adjustmentRequests === baseline.adjustmentRequests &&
    stored.totalRequests === baseline.totalRequests &&
    stored.closedBy === baseline.closedBy &&
    stored.actorSource === baseline.actorSource &&
    Date.parse(stored.closedAt) === Date.parse(baseline.closedAt)
  );
}

/** A stored timestamptz as ISO text, whether pg returns a Date or a string. */
function storedTimestamp(value: unknown, field: string): string {
  const raw = isRecord(value) ? value[field] : undefined;
  const parsed =
    raw instanceof Date
      ? raw
      : typeof raw === 'string'
        ? new Date(raw)
        : undefined;
  if (parsed === undefined || Number.isNaN(parsed.getTime())) {
    throw internalError(`billing closure field ${field} is invalid`);
  }
  return parsed.toISOString();
}
