import { safeNonNegativeCount } from '@/common/counts/safe-non-negative-count';
import { internalError } from '@/common/errors/app-error';
import { isRecord } from '@/common/is-record';
import type {
  QuotaOrganizationSnapshot,
  QuotaReconciliationSnapshotPort,
  QuotaReconciliationTarget,
} from '@/modules/metering/quota/application/quota-reconciliation.port';
import { billableRequestSql } from '@/modules/metering/usage-recording/infrastructure/postgres/billable-request-sql';
import type { PrismaMeteringClient } from '@/modules/metering/usage-recording/infrastructure/prisma-metering.client';

import { queryRawRows } from '@/modules/persistence/persistence.module';
export const QUOTA_RECONCILIATION_SQL = `
  SELECT
    o.id AS organization_id,
    o.monthly_request_quota AS quota,
    COALESCE((
      SELECT COUNT(*)::bigint
      FROM usage_records AS u
      WHERE u.organization_id = o.id
        AND u.created_at >= $1
        AND u.created_at < $2
        AND ${billableRequestSql('u')}
    ), 0) AS billable_count
  FROM organizations AS o
  WHERE o.monthly_request_quota IS NOT NULL
  ORDER BY o.id
`;

function safeNonNegativeInteger(value: unknown, field: string): number {
  const parsed = safeNonNegativeCount(value);
  if (parsed === undefined) {
    throw internalError(`quota reconciliation field ${field} is invalid`);
  }
  return parsed;
}

interface QuotaReconciliationRow {
  readonly organization_id: string;
  readonly quota: number | null;
  readonly billable_count: bigint;
}

function snapshotFromRow(value: unknown): QuotaOrganizationSnapshot {
  if (!isRecord(value)) {
    throw internalError('quota reconciliation row is invalid');
  }
  const row = value;
  if (
    typeof row['organization_id'] !== 'string' ||
    row['organization_id'].length === 0
  ) {
    throw internalError('quota reconciliation organization is invalid');
  }

  const quota = row['quota'] ?? row['monthly_request_quota'];
  return {
    organizationId: row['organization_id'],
    monthlyRequestQuota:
      quota === null || quota === undefined
        ? null
        : safeNonNegativeInteger(quota, 'quota'),
    billableRequestCount: safeNonNegativeInteger(
      row['billable_count'],
      'billable_count',
    ),
  };
}

function orderSnapshots(
  snapshots: readonly QuotaOrganizationSnapshot[],
): readonly QuotaOrganizationSnapshot[] {
  return [...snapshots].sort((left, right) => {
    if (left.organizationId < right.organizationId) return -1;
    if (left.organizationId > right.organizationId) return 1;
    return 0;
  });
}

export class PostgresQuotaReconciliationRepository
  implements QuotaReconciliationSnapshotPort
{
  constructor(private readonly client: PrismaMeteringClient) {}

  async list(
    target: QuotaReconciliationTarget,
  ): Promise<readonly QuotaOrganizationSnapshot[]> {
    const rows = await queryRawRows<QuotaReconciliationRow>(
      this.client,
      QUOTA_RECONCILIATION_SQL,
      [target.from, target.to],
      {
        organization_id: 'pg/text@1',
        quota: 'pg/int4@1',
        billable_count: 'pg/int8@1',
      },
    );
    return orderSnapshots(rows.map(snapshotFromRow));
  }

  async close(): Promise<void> {
    await this.client.close();
  }
}
