import { internalError } from '@/common/errors/app-error';
import { isRecord } from '@/common/is-record';
import { asDate } from '@/common/postgres/row-readers';
import {
  RESTORE_BASELINE_LIMITS,
  type RestoreAllowanceEvidence,
  type RestoreBillingAdjustment,
  type RestoreBillingClosure,
  type RestoreDispatchInventoryRow,
  type RestoreIdempotencyRecord,
  type RestoreInventory,
  type RestoreRequestInventoryRow,
  type RestoreSandboxReservation,
  type RestoreUsageCount,
} from './restore-baseline';

/**
 * Reads and writes the PostgreSQL half of the restore evidence (#2440). Every
 * statement is parameterized and maps rows explicitly; no statement returns a
 * request body, a response body, a credential or token totals.
 */
export interface RestoreQueryClient {
  $queryRawUnsafe<T = unknown>(query: string, ...values: unknown[]): Promise<T>;
  /** For statements whose only result is PostgreSQL's `void` (a lock). */
  $executeRawUnsafe(query: string, ...values: unknown[]): Promise<number>;
}

/** The admission budget seam: what one Organization's allowance reads as. */
export type RestoreAllowanceReader = (organizationId: string) => Promise<{
  readonly monthlyLimit: number;
  readonly reserved: number;
  readonly sharedMonthlyLimit: number;
  readonly sharedReserved: number;
} | null>;

async function readEffectiveAllowances(
  allowanceFor: RestoreAllowanceReader,
  organizationIds: readonly string[],
  monthStart: string,
): Promise<RestoreAllowanceEvidence['effective']> {
  const effective: RestoreAllowanceEvidence['effective'][number][] = [];
  for (const organizationId of organizationIds) {
    const snapshot = await allowanceFor(organizationId);
    if (snapshot === null) continue;
    effective.push({ organizationId, monthStart, ...snapshot });
  }
  return effective;
}

const USAGE_COUNTS_SQL = `
  SELECT organization_id, operation,
         to_char(date_trunc('month', created_at AT TIME ZONE 'UTC'), 'YYYY-MM') AS month,
         COUNT(*) FILTER (WHERE outcome = 'success')::bigint AS success,
         COUNT(*) FILTER (WHERE outcome = 'success' AND billable_requests = 1)::bigint AS billable
  FROM usage_records
  WHERE created_at >= $1 AND created_at <= $2
  GROUP BY organization_id, operation, month
  ORDER BY organization_id, operation, month
`;

const REQUEST_INVENTORY_SQL = `
  SELECT request_id, organization_id, operation, environment, outcome,
         billable_requests, created_at
  FROM usage_records
  WHERE created_at >= $1 AND created_at <= $2
  ORDER BY created_at, request_id
  LIMIT $3
`;

const REQUEST_INVENTORY_TOTAL_SQL = `
  SELECT COUNT(*)::bigint AS total
  FROM usage_records
  WHERE created_at >= $1 AND created_at <= $2
`;

const DISPATCH_INVENTORY_SQL = `
  SELECT attempt_id::text AS attempt_id, request_id, organization_id, operation,
         environment, outcome, created_at
  FROM dispatch_attempts
  WHERE created_at >= $1 AND created_at <= $2
  ORDER BY created_at, attempt_id
  LIMIT $3
`;

const DISPATCH_INVENTORY_TOTAL_SQL = `
  SELECT COUNT(*)::bigint AS total
  FROM dispatch_attempts
  WHERE created_at >= $1 AND created_at <= $2
`;

const SANDBOX_RESERVATIONS_SQL = `
  SELECT request_id, organization_id, month_start::text AS month_start, pool, status
  FROM sandbox_dispatch_reservations
  WHERE month_start >= $1::date
  ORDER BY request_id
  LIMIT $2
`;

const SANDBOX_RESERVATIONS_TOTAL_SQL = `
  SELECT COUNT(*)::bigint AS total
  FROM sandbox_dispatch_reservations
  WHERE month_start >= $1::date
`;

const SANDBOX_RESERVATION_ORGANIZATIONS_SQL = `
  SELECT DISTINCT organization_id
  FROM sandbox_dispatch_reservations
  WHERE month_start >= $1::date
  ORDER BY organization_id
`;

const SANDBOX_ALLOWANCE_SQL = `
  SELECT month_start::text AS month_start, allowance
  FROM sandbox_allowance_defaults
  ORDER BY month_start
`;

const SANDBOX_OVERRIDES_SQL = `
  SELECT organization_id, month_start::text AS month_start, allowance
  FROM sandbox_allowance_overrides
  ORDER BY organization_id, month_start
`;

const IDEMPOTENCY_SQL = `
  SELECT operation, COALESCE(organization_id, '') AS organization_id, actor_scope,
         encode(sha256(idempotency_key::bytea), 'hex') AS key_sha256, state, expires_at
  FROM idempotency_records
  WHERE created_at >= $1 OR expires_at >= $1
  ORDER BY organization_id, operation, actor_scope, key_sha256
  LIMIT $2
`;

const IDEMPOTENCY_TOTAL_SQL = `
  SELECT COUNT(*)::bigint AS total
  FROM idempotency_records
  WHERE created_at >= $1 OR expires_at >= $1
`;

const BILLING_CLOSURES_SQL = `
  SELECT organization_id,
         to_char(billing_month, 'YYYY-MM') AS month,
         operation, billable_requests, adjustment_requests, total_requests,
         closed_by, actor_source, closed_at
  FROM billing_month_closures
  ORDER BY organization_id, billing_month, operation
`;

const BILLING_ADJUSTMENTS_SQL = `
  SELECT id, organization_id,
         to_char(billing_month, 'YYYY-MM') AS month,
         operation, requests, reason, corrects, actor, actor_source, created_at
  FROM billing_adjustments
  ORDER BY organization_id, billing_month, created_at, id
`;

export interface RestoreUsageEvidence {
  readonly usage: readonly RestoreUsageCount[];
  readonly requests: RestoreInventory<RestoreRequestInventoryRow>;
  readonly dispatchAttempts: RestoreInventory<RestoreDispatchInventoryRow>;
  readonly sandbox: {
    readonly reserved: RestoreInventory<RestoreSandboxReservation>;
    readonly released: RestoreInventory<RestoreSandboxReservation>;
    readonly allowance: RestoreAllowanceEvidence;
  };
  readonly idempotency: RestoreInventory<RestoreIdempotencyRecord>;
  readonly billing: {
    readonly closures: readonly RestoreBillingClosure[];
    readonly adjustments: readonly RestoreBillingAdjustment[];
  };
}

function row(value: unknown, field: string): Record<string, unknown> {
  if (!isRecord(value)) {
    throw internalError(`restore evidence field ${field} is invalid`);
  }
  return value;
}

function text(value: unknown, field: string): string {
  if (typeof value !== 'string') {
    throw internalError(`restore evidence field ${field} is invalid`);
  }
  return value;
}

function count(value: unknown, field: string): number {
  const parsed =
    typeof value === 'bigint'
      ? Number(value)
      : typeof value === 'number'
        ? value
        : Number.NaN;
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw internalError(`restore evidence field ${field} is invalid`);
  }
  return parsed;
}

function signed(value: unknown, field: string): number {
  const parsed =
    typeof value === 'bigint'
      ? Number(value)
      : typeof value === 'number'
        ? value
        : Number.NaN;
  if (!Number.isSafeInteger(parsed)) {
    throw internalError(`restore evidence field ${field} is invalid`);
  }
  return parsed;
}

function iso(value: unknown, field: string): string {
  const parsed = asDate(value);
  if (parsed === undefined) {
    throw internalError(`restore evidence field ${field} is invalid`);
  }
  return parsed.toISOString();
}

/** Every section in one pass over one connection, in a fixed order. */
export async function readRestoreUsageEvidence(
  client: RestoreQueryClient,
  input: {
    readonly from: Date;
    readonly to: Date;
    readonly monthStart: string;
    /** The admission budget seam, for the effective allowance snapshot. */
    readonly allowanceFor?: RestoreAllowanceReader;
  },
): Promise<RestoreUsageEvidence> {
  const { from, to, monthStart, allowanceFor } = input;

  const usageRows = await client.$queryRawUnsafe<readonly unknown[]>(
    USAGE_COUNTS_SQL,
    from,
    to,
  );
  const usage = usageRows.map((value) => {
    const entry = row(value, 'usage');
    return {
      organizationId: text(entry['organization_id'], 'organization_id'),
      operation: text(entry['operation'], 'operation'),
      month: text(entry['month'], 'month'),
      success: count(entry['success'], 'success'),
      billable: count(entry['billable'], 'billable'),
    };
  });

  const requestRows = await client.$queryRawUnsafe<readonly unknown[]>(
    REQUEST_INVENTORY_SQL,
    from,
    to,
    RESTORE_BASELINE_LIMITS.requestInventory,
  );
  const requestTotalRows = await client.$queryRawUnsafe<readonly unknown[]>(
    REQUEST_INVENTORY_TOTAL_SQL,
    from,
    to,
  );
  const requestTotal = count(
    row(requestTotalRows[0], 'total')['total'],
    'total',
  );
  const requests: RestoreInventory<RestoreRequestInventoryRow> = {
    total: requestTotal,
    rows: requestRows.map((value) => {
      const entry = row(value, 'requests');
      return {
        requestId: text(entry['request_id'], 'request_id'),
        organizationId: text(entry['organization_id'], 'organization_id'),
        operation: text(entry['operation'], 'operation'),
        environment: text(entry['environment'], 'environment'),
        outcome: text(entry['outcome'], 'outcome'),
        billableRequests: count(
          entry['billable_requests'],
          'billable_requests',
        ),
        createdAt: iso(entry['created_at'], 'created_at'),
      };
    }),
    truncated: requestRows.length < requestTotal,
  };

  const dispatchRows = await client.$queryRawUnsafe<readonly unknown[]>(
    DISPATCH_INVENTORY_SQL,
    from,
    to,
    RESTORE_BASELINE_LIMITS.dispatchInventory,
  );
  const dispatchTotalRows = await client.$queryRawUnsafe<readonly unknown[]>(
    DISPATCH_INVENTORY_TOTAL_SQL,
    from,
    to,
  );
  const dispatchTotal = count(
    row(dispatchTotalRows[0], 'total')['total'],
    'total',
  );
  const dispatchAttempts: RestoreInventory<RestoreDispatchInventoryRow> = {
    total: dispatchTotal,
    rows: dispatchRows.map((value) => {
      const entry = row(value, 'dispatchAttempts');
      return {
        attemptId: text(entry['attempt_id'], 'attempt_id'),
        requestId: text(entry['request_id'], 'request_id'),
        organizationId: text(entry['organization_id'], 'organization_id'),
        operation: text(entry['operation'], 'operation'),
        environment: text(entry['environment'], 'environment'),
        outcome:
          entry['outcome'] === null ? null : text(entry['outcome'], 'outcome'),
        createdAt: iso(entry['created_at'], 'created_at'),
      };
    }),
    truncated: dispatchRows.length < dispatchTotal,
  };

  const sandboxRows = await client.$queryRawUnsafe<readonly unknown[]>(
    SANDBOX_RESERVATIONS_SQL,
    monthStart,
    RESTORE_BASELINE_LIMITS.sandboxReservations,
  );
  const sandboxTotal = count(
    row(
      (
        await client.$queryRawUnsafe<readonly unknown[]>(
          SANDBOX_RESERVATIONS_TOTAL_SQL,
          monthStart,
        )
      )[0],
      'total',
    )['total'],
    'total',
  );
  const sandboxRowsParsed = sandboxRows.map((value) => {
    const entry = row(value, 'sandbox');
    const status = text(entry['status'], 'status');
    if (status !== 'reserved' && status !== 'released') {
      throw internalError('restore evidence field sandbox.status is invalid');
    }
    return {
      requestId: text(entry['request_id'], 'request_id'),
      organizationId: text(entry['organization_id'], 'organization_id'),
      monthStart: text(entry['month_start'], 'month_start'),
      pool: text(entry['pool'], 'pool'),
      status,
    } satisfies RestoreSandboxReservation;
  });
  const reservationOrganizations = (
    await client.$queryRawUnsafe<readonly unknown[]>(
      SANDBOX_RESERVATION_ORGANIZATIONS_SQL,
      monthStart,
    )
  ).map((value) =>
    text(row(value, 'sandbox')['organization_id'], 'organization_id'),
  );

  // A limit whose month rows were rolled back is a replenished allowance, so
  // the policy itself is evidence: the latest default and every override.
  const allowanceRows = await client.$queryRawUnsafe<readonly unknown[]>(
    SANDBOX_ALLOWANCE_SQL,
  );
  const overrideRows = await client.$queryRawUnsafe<readonly unknown[]>(
    SANDBOX_OVERRIDES_SQL,
  );
  const allowance: RestoreAllowanceEvidence = {
    defaults: allowanceRows.map((value) => {
      const entry = row(value, 'sandbox.allowance.defaults');
      return {
        monthStart: text(entry['month_start'], 'month_start'),
        allowance: count(entry['allowance'], 'allowance'),
      };
    }),
    overrides: overrideRows.map((value) => {
      const entry = row(value, 'sandbox.allowance.overrides');
      return {
        organizationId: text(entry['organization_id'], 'organization_id'),
        monthStart: text(entry['month_start'], 'month_start'),
        allowance: count(entry['allowance'], 'allowance'),
      };
    }),
    // The effective limit and consumed counts per Organization, read through
    // the admission seam so a rolled-back month or a raised limit is visible.
    effective:
      allowanceFor === undefined
        ? []
        : await readEffectiveAllowances(
            allowanceFor,
            reservationOrganizations,
            monthStart,
          ),
  };

  const idempotencyRows = await client.$queryRawUnsafe<readonly unknown[]>(
    IDEMPOTENCY_SQL,
    from,
    RESTORE_BASELINE_LIMITS.idempotencyRecords,
  );
  const idempotencyTotal = count(
    row(
      (
        await client.$queryRawUnsafe<readonly unknown[]>(
          IDEMPOTENCY_TOTAL_SQL,
          from,
        )
      )[0],
      'total',
    )['total'],
    'total',
  );
  const idempotencyRowsParsed = idempotencyRows.map((value) => {
    const entry = row(value, 'idempotency');
    const state = text(entry['state'], 'state');
    if (state !== 'pending' && state !== 'completed' && state !== 'failed') {
      throw internalError(
        'restore evidence field idempotency.state is invalid',
      );
    }
    return {
      operation: text(entry['operation'], 'operation'),
      organizationId: text(entry['organization_id'], 'organization_id'),
      actorScope: text(entry['actor_scope'], 'actor_scope'),
      keySha256: text(entry['key_sha256'], 'key_sha256'),
      state,
      expiresAt: iso(entry['expires_at'], 'expires_at'),
    } satisfies RestoreIdempotencyRecord;
  });
  const idempotency: RestoreInventory<RestoreIdempotencyRecord> = {
    total: idempotencyTotal,
    rows: idempotencyRowsParsed,
    truncated: idempotencyRowsParsed.length < idempotencyTotal,
  };

  const closureRows =
    await client.$queryRawUnsafe<readonly unknown[]>(BILLING_CLOSURES_SQL);
  const adjustmentsRows = await client.$queryRawUnsafe<readonly unknown[]>(
    BILLING_ADJUSTMENTS_SQL,
  );
  if (
    closureRows.length > RESTORE_BASELINE_LIMITS.billingRows ||
    adjustmentsRows.length > RESTORE_BASELINE_LIMITS.billingRows
  ) {
    throw internalError('restore evidence billing rows exceed the limit');
  }
  const closures = closureRows.map((value) => {
    const entry = row(value, 'billing.closures');
    return {
      organizationId: text(entry['organization_id'], 'organization_id'),
      month: text(entry['month'], 'month'),
      operation: text(entry['operation'], 'operation'),
      billableRequests: count(entry['billable_requests'], 'billable_requests'),
      adjustmentRequests: signed(
        entry['adjustment_requests'],
        'adjustment_requests',
      ),
      totalRequests: signed(entry['total_requests'], 'total_requests'),
      closedBy: text(entry['closed_by'], 'closed_by'),
      actorSource: text(entry['actor_source'], 'actor_source'),
      closedAt: iso(entry['closed_at'], 'closed_at'),
    } satisfies RestoreBillingClosure;
  });
  const adjustments = adjustmentsRows.map((value) => {
    const entry = row(value, 'billing.adjustments');
    return {
      id: text(entry['id'], 'id'),
      organizationId: text(entry['organization_id'], 'organization_id'),
      month: text(entry['month'], 'month'),
      operation: text(entry['operation'], 'operation'),
      requests: signed(entry['requests'], 'requests'),
      reason: text(entry['reason'], 'reason'),
      corrects: entry['corrects'],
      actor: text(entry['actor'], 'actor'),
      actorSource: text(entry['actor_source'], 'actor_source'),
      createdAt: iso(entry['created_at'], 'created_at'),
    } satisfies RestoreBillingAdjustment;
  });

  return {
    usage,
    requests,
    dispatchAttempts,
    sandbox: {
      reserved: {
        total: sandboxRowsParsed.filter((entry) => entry.status === 'reserved')
          .length,
        rows: sandboxRowsParsed.filter((entry) => entry.status === 'reserved'),
        truncated: sandboxRowsParsed.length < sandboxTotal,
      },
      released: {
        total: sandboxRowsParsed.filter((entry) => entry.status === 'released')
          .length,
        rows: sandboxRowsParsed.filter((entry) => entry.status === 'released'),
        truncated: sandboxRowsParsed.length < sandboxTotal,
      },
      allowance,
    },
    idempotency,
    billing: { closures, adjustments },
  };
}

/** Current closure/adjustment identities for the billing guard. */
export async function readBillingIdentities(
  client: RestoreQueryClient,
): Promise<{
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
  const closures = await client.$queryRawUnsafe<readonly unknown[]>(
    `SELECT organization_id, to_char(billing_month, 'YYYY-MM') AS month, operation,
            total_requests
     FROM billing_month_closures
     ORDER BY organization_id, billing_month, operation`,
  );
  const adjustments = await client.$queryRawUnsafe<readonly unknown[]>(
    `SELECT id, organization_id, to_char(billing_month, 'YYYY-MM') AS month
     FROM billing_adjustments
     ORDER BY organization_id, billing_month, id`,
  );
  return {
    closures: closures.map((value) => {
      const entry = row(value, 'closures');
      return {
        organizationId: text(entry['organization_id'], 'organization_id'),
        month: text(entry['month'], 'month'),
        operation: text(entry['operation'], 'operation'),
        totalRequests: signed(entry['total_requests'], 'total_requests'),
      };
    }),
    adjustments: adjustments.map((value) => {
      const entry = row(value, 'adjustments');
      return {
        id: text(entry['id'], 'id'),
        organizationId: text(entry['organization_id'], 'organization_id'),
        month: text(entry['month'], 'month'),
      };
    }),
  };
}
