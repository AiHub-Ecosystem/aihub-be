import { internalError } from '@/common/errors/app-error';
import type { BillingIdentities } from './billing-statement';

export type { BillingIdentities };

/**
 * The closure/adjustment identity reads shared by the billing guard, the
 * usage retention guard and the restore baseline (#2440). They live in the
 * billing feature, which owns the two tables, so no other feature repeats
 * their SQL or mapping (ADR-0232).
 */
export const BILLING_IDENTITIES_CLOSURES_SQL = `
  SELECT organization_id, to_char(billing_month, 'YYYY-MM') AS month, operation,
         total_requests
  FROM billing_month_closures
  ORDER BY organization_id, billing_month, operation
`;

export const BILLING_IDENTITIES_ADJUSTMENTS_SQL = `
  SELECT id, organization_id, to_char(billing_month, 'YYYY-MM') AS month
  FROM billing_adjustments
  ORDER BY organization_id, billing_month, id
`;

/** One raw row reader: the only thing these statements need. */
export interface BillingIdentityQueryPort {
  $queryRawUnsafe<T = unknown>(query: string, ...values: unknown[]): Promise<T>;
}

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
  reader: BillingIdentityQueryPort,
): Promise<BillingIdentities> {
  const closures = await reader.$queryRawUnsafe<
    readonly Record<string, unknown>[]
  >(BILLING_IDENTITIES_CLOSURES_SQL);
  const adjustments = await reader.$queryRawUnsafe<
    readonly Record<string, unknown>[]
  >(BILLING_IDENTITIES_ADJUSTMENTS_SQL);
  return billingIdentitiesFromRows(closures, adjustments);
}
