import { internalError } from '@/common/errors/app-error';
import { asDate } from '@/common/postgres/row-readers';
import { AIHUB_ENVIRONMENTS } from '@/common/request-context/aihub-environment';
import {
  type PostgresRawRow,
  type PostgresRawValue,
  type PrismaClient,
  queryRawRows,
} from '@/modules/persistence/persistence.module';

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
import { billingAdjustmentTarget, oneOf } from './restore-baseline-fields';
import {
  ALLOWANCE_DEFAULT_CODECS,
  ALLOWANCE_OVERRIDE_CODECS,
  BILLING_ADJUSTMENT_CODECS,
  BILLING_CLOSURE_CODECS,
  DISPATCH_INVENTORY_CODECS,
  IDEMPOTENCY_CODECS,
  ORGANIZATION_CODECS,
  REQUEST_INVENTORY_CODECS,
  SANDBOX_RESERVATION_CODECS,
  TOTAL_CODECS,
  USAGE_COUNT_CODECS,
} from './restore-postgres-evidence-codecs';
import {
  BILLING_ADJUSTMENTS_SQL,
  BILLING_CLOSURES_SQL,
  DISPATCH_INVENTORY_SQL,
  DISPATCH_INVENTORY_TOTAL_SQL,
  IDEMPOTENCY_SQL,
  IDEMPOTENCY_TOTAL_SQL,
  REQUEST_INVENTORY_SQL,
  REQUEST_INVENTORY_TOTAL_SQL,
  SANDBOX_ALLOWANCE_SQL,
  SANDBOX_OVERRIDES_SQL,
  SANDBOX_RESERVATIONS_SQL,
  SANDBOX_RESERVATIONS_TOTAL_SQL,
  SANDBOX_RESERVATION_ORGANIZATIONS_SQL,
  USAGE_COUNTS_SQL,
} from './restore-postgres-evidence-sql';

import { sandboxInventory } from './restore-evidence-report';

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

/**
 * Reads and writes the PostgreSQL half of the restore evidence (#2440). Every
 * statement is parameterized and maps rows explicitly; no statement returns a
 * request body, a response body, a credential or token totals.
 */
export type RestoreQueryClient = Pick<
  PrismaClient,
  'raw' | 'query' | 'execute'
>;

/**
 * The admission budget seam: what one Organization's allowance reads as for
 * the baseline month. `null` means the policy could not be read, which is an
 * explicit unknown, never a default.
 */
export type RestoreAllowanceReader = (
  organizationId: string,
  monthStart: Date,
) => Promise<{
  readonly monthlyLimit: number;
  readonly reserved: number;
  readonly sharedMonthlyLimit: number;
  readonly sharedReserved: number;
} | null>;

async function readEffectiveAllowances(
  allowanceFor: RestoreAllowanceReader,
  organizationIds: readonly string[],
  monthStart: string,
): Promise<Pick<RestoreAllowanceEvidence, 'effective' | 'unreadable'>> {
  const effective: RestoreAllowanceEvidence['effective'][number][] = [];
  const unreadable: string[] = [];
  for (const organizationId of organizationIds) {
    // Reads the baseline month, not the current one: a dump or a UTC boundary
    // must not compare against another month's policy.
    const snapshot = await allowanceFor(
      organizationId,
      new Date(`${monthStart}T00:00:00.000Z`),
    );
    if (snapshot === null) {
      // An unreadable policy is kept as an explicit unknown; dropping it
      // would let the gate clear as if the allowance had no rows.
      unreadable.push(organizationId);
      continue;
    }
    effective.push({ organizationId, monthStart, ...snapshot });
  }
  return { effective, unreadable };
}

/** The UTC month of a window date, as `YYYY-MM-01`. */
export function monthStartOf(date: Date): string {
  return `${date.toISOString().slice(0, 7)}-01`;
}

function row(value: PostgresRawRow | undefined, field: string): PostgresRawRow {
  if (value === undefined) {
    throw internalError(`restore evidence field ${field} is invalid`);
  }
  return value;
}

function text(value: PostgresRawValue | undefined, field: string): string {
  if (typeof value !== 'string') {
    throw internalError(`restore evidence field ${field} is invalid`);
  }
  return value;
}

function count(value: PostgresRawValue | undefined, field: string): number {
  const parsed =
    typeof value === 'bigint'
      ? Number(value)
      : typeof value === 'number'
        ? value
        : typeof value === 'string' && /^\d+$/.test(value)
          ? Number(value)
          : Number.NaN;
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw internalError(`restore evidence field ${field} is invalid`);
  }
  return parsed;
}

function signed(value: PostgresRawValue | undefined, field: string): number {
  const parsed =
    typeof value === 'bigint'
      ? Number(value)
      : typeof value === 'number'
        ? value
        : typeof value === 'string' && /^-?\d+$/.test(value)
          ? Number(value)
          : Number.NaN;
  if (!Number.isSafeInteger(parsed)) {
    throw internalError(`restore evidence field ${field} is invalid`);
  }
  return parsed;
}

function iso(value: PostgresRawValue | undefined, field: string): string {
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

  const usageRows = await queryRawRows(
    client,
    USAGE_COUNTS_SQL,
    [from, to],
    USAGE_COUNT_CODECS,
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

  const requestRows = await queryRawRows(
    client,
    REQUEST_INVENTORY_SQL,
    [from, to, RESTORE_BASELINE_LIMITS.requestInventory],
    REQUEST_INVENTORY_CODECS,
  );
  const requestTotalRows = await queryRawRows(
    client,
    REQUEST_INVENTORY_TOTAL_SQL,
    [from, to],
    TOTAL_CODECS,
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
        environment: oneOf(
          entry['environment'],
          AIHUB_ENVIRONMENTS,
          'environment',
        ),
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

  const dispatchRows = await queryRawRows(
    client,
    DISPATCH_INVENTORY_SQL,
    [from, to, RESTORE_BASELINE_LIMITS.dispatchInventory],
    DISPATCH_INVENTORY_CODECS,
  );
  const dispatchTotalRows = await queryRawRows(
    client,
    DISPATCH_INVENTORY_TOTAL_SQL,
    [from, to],
    TOTAL_CODECS,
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
        environment: oneOf(
          entry['environment'],
          AIHUB_ENVIRONMENTS,
          'environment',
        ),
        outcome:
          entry['outcome'] === null ? null : text(entry['outcome'], 'outcome'),
        createdAt: iso(entry['created_at'], 'created_at'),
      };
    }),
    truncated: dispatchRows.length < dispatchTotal,
  };

  const sandboxRows = await queryRawRows(
    client,
    SANDBOX_RESERVATIONS_SQL,
    [monthStart, RESTORE_BASELINE_LIMITS.sandboxReservations],
    SANDBOX_RESERVATION_CODECS,
  );
  const sandboxTotal = count(
    row(
      (
        await queryRawRows(
          client,
          SANDBOX_RESERVATIONS_TOTAL_SQL,
          [monthStart],
          TOTAL_CODECS,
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
      apiKeyId:
        entry['api_key_id'] === null
          ? null
          : text(entry['api_key_id'], 'api_key_id'),
      monthStart: text(entry['month_start'], 'month_start'),
      pool: text(entry['pool'], 'pool'),
      status,
    } satisfies RestoreSandboxReservation;
  });
  const reservationOrganizations = (
    await queryRawRows(
      client,
      SANDBOX_RESERVATION_ORGANIZATIONS_SQL,
      [monthStart],
      ORGANIZATION_CODECS,
    )
  ).map((value) =>
    text(row(value, 'sandbox')['organization_id'], 'organization_id'),
  );

  // A limit whose month rows were rolled back is a replenished allowance, so
  // the policy itself is evidence: the latest default and every override.
  const allowanceRows = await queryRawRows(
    client,
    SANDBOX_ALLOWANCE_SQL,
    [],
    ALLOWANCE_DEFAULT_CODECS,
  );
  const overrideRows = await queryRawRows(
    client,
    SANDBOX_OVERRIDES_SQL,
    [],
    ALLOWANCE_OVERRIDE_CODECS,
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
    ...(allowanceFor === undefined
      ? { effective: [] }
      : await readEffectiveAllowances(
          allowanceFor,
          reservationOrganizations,
          monthStart,
        )),
  };

  const idempotencyRows = await queryRawRows(
    client,
    IDEMPOTENCY_SQL,
    [from, RESTORE_BASELINE_LIMITS.idempotencyRecords],
    IDEMPOTENCY_CODECS,
  );
  const idempotencyTotal = count(
    row(
      (
        await queryRawRows(client, IDEMPOTENCY_TOTAL_SQL, [from], TOTAL_CODECS)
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

  const closureRows = await queryRawRows(
    client,
    BILLING_CLOSURES_SQL,
    [],
    BILLING_CLOSURE_CODECS,
  );
  const adjustmentsRows = await queryRawRows(
    client,
    BILLING_ADJUSTMENTS_SQL,
    [],
    BILLING_ADJUSTMENT_CODECS,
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
      corrects: billingAdjustmentTarget(entry['corrects']),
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
      // The overall read is bounded, so the split of the sampled rows is what
      // is known exactly; the tail beyond the bound stays unknown, and
      // truncation is the same fact for both statuses.
      reserved: sandboxInventory(sandboxRowsParsed, 'reserved', sandboxTotal),
      released: sandboxInventory(sandboxRowsParsed, 'released', sandboxTotal),
      allowance,
    },
    idempotency,
    billing: { closures, adjustments },
  };
}
