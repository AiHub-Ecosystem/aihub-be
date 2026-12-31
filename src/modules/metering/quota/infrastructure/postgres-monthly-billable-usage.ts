import { safeNonNegativeCount } from '@/common/counts/safe-non-negative-count';
import { internalError } from '@/common/errors/app-error';
import type { MonthlyBillableUsagePort } from '@/modules/metering/quota/application/monthly-billable-usage.port';
import { billableRequestSql } from '@/modules/metering/usage-recording/infrastructure/postgres/billable-request-sql';
import type { PrismaMeteringClient } from '@/modules/metering/usage-recording/infrastructure/prisma-metering.client';
import { queryRawRows } from '@/modules/persistence/persistence.module';

/** One Organization's billable count, with the reconciliation job's filter. */
export const MONTHLY_BILLABLE_USAGE_SQL = `
  SELECT COUNT(*) FILTER (
    WHERE ${billableRequestSql()}
  )::bigint AS billable_count
  FROM usage_records
  WHERE organization_id = $1
    AND created_at >= $2
    AND created_at < $3
`;

/**
 * Durable usage for seeding a quota counter Redis lost (#371). It counts the
 * same rows `quota:reconcile` overwrites the counter with.
 */
export class PostgresMonthlyBillableUsage implements MonthlyBillableUsagePort {
  constructor(private readonly client: PrismaMeteringClient) {}

  async billableCount(
    organizationId: string,
    from: Date,
    to: Date,
  ): Promise<number> {
    const rows = await queryRawRows(
      this.client,
      MONTHLY_BILLABLE_USAGE_SQL,
      [organizationId, from, to],
      { billable_count: 'pg/int8@1' },
    );
    const count = safeNonNegativeCount(rows[0]?.['billable_count']);
    if (count === undefined) {
      throw internalError('monthly billable usage is invalid');
    }
    return count;
  }
}
