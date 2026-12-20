import { internalError } from '@/common/errors/app-error';
import type {
  BillingIdentityPort,
  BillingIdentityScope,
} from '@/modules/metering/billing/application/billing-identities';
import type { BillingIdentities } from '@/modules/metering/billing/application/billing-statement';

/**
 * The closure/adjustment identity reads, owned here because billing owns the
 * two tables and their SQL (#2440, ADR-0232). Scoped to one Organization and
 * month when a scope is given, so a close or adjustment guard compares only
 * what its month lock covers (ADR-0273); a null scope serves the read-only
 * whole-baseline check.
 */
export const BILLING_IDENTITIES_CLOSURES_SQL = `
  SELECT organization_id, to_char(billing_month, 'YYYY-MM') AS month, operation,
         total_requests
  FROM billing_month_closures
  WHERE ($1::text IS NULL OR organization_id = $1)
    AND ($2::date IS NULL OR billing_month = $2::date)
  ORDER BY organization_id, billing_month, operation
`;

export const BILLING_IDENTITIES_ADJUSTMENTS_SQL = `
  SELECT id, organization_id, to_char(billing_month, 'YYYY-MM') AS month
  FROM billing_adjustments
  WHERE ($1::text IS NULL OR organization_id = $1)
    AND ($2::date IS NULL OR billing_month = $2::date)
  ORDER BY organization_id, billing_month, id
`;

function text(value: unknown, field: string): string {
  if (typeof value !== 'string') {
    throw internalError(`billing identity field ${field} is invalid`);
  }
  return value;
}

function count(value: unknown): number {
  const parsed =
    typeof value === 'bigint'
      ? Number(value)
      : typeof value === 'number'
        ? value
        : Number.NaN;
  if (!Number.isSafeInteger(parsed)) {
    throw internalError('billing identity total is invalid');
  }
  return parsed;
}

export function billingIdentitiesFromRows(
  closures: readonly Record<string, unknown>[],
  adjustments: readonly Record<string, unknown>[],
): BillingIdentities {
  return {
    closures: closures.map((row) => ({
      organizationId: text(row['organization_id'], 'organization_id'),
      month: text(row['month'], 'month'),
      operation: text(row['operation'], 'operation'),
      totalRequests: count(row['total_requests']),
    })),
    adjustments: adjustments.map((row) => ({
      id: text(row['id'], 'id'),
      organizationId: text(row['organization_id'], 'organization_id'),
      month: text(row['month'], 'month'),
    })),
  };
}

/** Reads both identity sets through any raw query client. */
export async function readBillingIdentitiesThrough(
  reader: BillingIdentityPort,
  scope?: BillingIdentityScope,
): Promise<BillingIdentities> {
  const organizationId = scope?.organizationId ?? null;
  const month = scope === undefined ? null : `${scope.month}-01`;
  const closures = await reader.$queryRawUnsafe<
    readonly Record<string, unknown>[]
  >(BILLING_IDENTITIES_CLOSURES_SQL, organizationId, month);
  const adjustments = await reader.$queryRawUnsafe<
    readonly Record<string, unknown>[]
  >(BILLING_IDENTITIES_ADJUSTMENTS_SQL, organizationId, month);
  return billingIdentitiesFromRows(closures, adjustments);
}
