import { quotaKeyForMonth } from '@/modules/metering/public/quota-counter';
import { QUOTA_TTL_SECONDS } from '@/modules/metering/quota/infrastructure/redis-quota-counter';
import type { RestoreApplyStep } from './restore-apply-plan';
import type { RestoreQueryClient } from './restore-postgres-evidence';
import {
  type RestoreRedisClient,
  readCounterOrNull,
} from './restore-redis-evidence';

const SANDBOX_INSERT_SQL = `
  INSERT INTO sandbox_dispatch_reservations
    (request_id, organization_id, month_start, pool, status)
  VALUES ($1, $2, $3::date, $4, 'reserved')
  ON CONFLICT (request_id) DO NOTHING
  RETURNING request_id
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
         total_requests
  FROM billing_month_closures
  WHERE organization_id = $1 AND billing_month = $2::date AND operation = $3
`;

const ADJUSTMENT_BY_ID_SQL = `
  SELECT id, organization_id, to_char(billing_month, 'YYYY-MM') AS month
  FROM billing_adjustments
  WHERE id = $1
`;

/** The same advisory lock `billing:statement` takes before it closes a month. */
const BILLING_MONTH_LOCK_SQL =
  'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))';

function billingMonthLockKey(organizationId: string, month: string): string {
  return `${organizationId}:billing-month:${month}`;
}

export interface RestoreApplyStepStores {
  readonly database: RestoreQueryClient & {
    $transaction<T>(
      work: (transaction: RestoreQueryClient) => Promise<T>,
    ): Promise<T>;
  };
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
 * retry after a partial apply sees the effect already done and skips it.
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
    const rows = await database.$queryRawUnsafe<readonly unknown[]>(
      SANDBOX_INSERT_SQL,
      step.reservation.requestId,
      step.reservation.organizationId,
      step.reservation.monthStart,
      step.reservation.pool,
    );
    return {
      kind: step.kind,
      request_id: step.reservation.requestId,
      outcome: rows.length > 0 ? 'reinserted' : 'already_present',
    };
  }

  if (step.kind === 'idempotency_failed') {
    // Never touches an unexpired or completed row: only an expired `pending`
    // one becomes a failed tombstone, and no response is stored.
    const rows = await database.$queryRawUnsafe<readonly unknown[]>(
      `UPDATE idempotency_records
       SET state = 'failed', response_status = NULL, response_body = NULL,
           metering_evidence = NULL, completed_at = NULL
       WHERE COALESCE(organization_id, '') = $1 AND operation = $2
         AND actor_scope = $3
         AND encode(sha256(idempotency_key::bytea), 'hex') = $4
         AND state = 'pending' AND expires_at <= $5
       RETURNING request_id`,
      step.record.organizationId,
      step.record.operation,
      step.record.actorScope,
      step.record.keySha256,
      new Date(step.record.expiresAt),
    );
    return {
      kind: step.kind,
      operation: step.record.operation,
      outcome: rows.length > 0 ? 'marked_failed' : 'already_settled',
    };
  }

  return database.$transaction(async (transaction) => {
    if (step.kind === 'billing_closure') {
      const closure = step.closure;
      await transaction.$executeRawUnsafe(
        BILLING_MONTH_LOCK_SQL,
        billingMonthLockKey(closure.organizationId, closure.month),
      );
      const existing = await transaction.$queryRawUnsafe<readonly unknown[]>(
        CLOSURES_FOR_MONTH_SQL,
        closure.organizationId,
        `${closure.month}-01`,
        closure.operation,
      );
      // Same Organization, month and operation already closed: idempotent, and
      // a different total is a conflict. Another operation's closure in the
      // month never blocks reinserting this missing one.
      if (existing.length > 0) {
        // Equal total: the row is already there (idempotent retry). A
        // different one was closed again after the restore: a conflict.
        const stored = existing[0];
        const storedTotal =
          typeof stored === 'object' && stored !== null
            ? (stored as Record<string, unknown>)['total_requests']
            : undefined;
        if (
          typeof storedTotal === 'bigint'
            ? Number(storedTotal) !== closure.totalRequests
            : storedTotal !== closure.totalRequests
        ) {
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
      const rows = await transaction.$queryRawUnsafe<readonly unknown[]>(
        CLOSURE_INSERT_SQL,
        closure.organizationId,
        `${closure.month}-01`,
        closure.operation,
        closure.billableRequests,
        closure.adjustmentRequests,
        closure.totalRequests,
        closure.closedBy,
        closure.actorSource,
        closure.closedAt,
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
    await transaction.$executeRawUnsafe(
      BILLING_MONTH_LOCK_SQL,
      billingMonthLockKey(adjustment.organizationId, adjustment.month),
    );
    const existing = await transaction.$queryRawUnsafe<readonly unknown[]>(
      ADJUSTMENT_BY_ID_SQL,
      adjustment.id,
    );
    if (existing.length > 0) {
      return {
        kind: step.kind,
        id: adjustment.id,
        outcome: 'already_present',
      };
    }
    const rows = await transaction.$queryRawUnsafe<readonly unknown[]>(
      ADJUSTMENT_INSERT_SQL,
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
    );
    return {
      kind: step.kind,
      id: adjustment.id,
      outcome: rows.length > 0 ? 'reinserted' : 'already_present',
    };
  });
}

// Raise-only in one script: ARGV[1]=count, ARGV[2]=ttl.
const RAISE_ONLY_SCRIPT = `
local current = redis.call('GET', KEYS[1])
if current and tonumber(current) > tonumber(ARGV[1]) then return 0 end
redis.call('SET', KEYS[1], ARGV[1], 'EX', ARGV[2])
return 1
`;
