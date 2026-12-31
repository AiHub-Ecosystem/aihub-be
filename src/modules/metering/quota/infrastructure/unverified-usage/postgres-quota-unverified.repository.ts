import {
  OPERATION_IDS,
  isOperationId,
} from '@/catalog/operations/operation-id';
import { safeNonNegativeCount } from '@/common/counts/safe-non-negative-count';
import { internalError } from '@/common/errors/app-error';
import { isRecord } from '@/common/is-record';
import type { QuotaUnverifiedSample } from '@/modules/metering/quota/infrastructure/unverified-usage/quota-unverified-metrics';
import type { PrismaMeteringClient } from '@/modules/metering/usage-recording/infrastructure/prisma-metering.client';
import { queryRawRows } from '@/modules/persistence/persistence.module';

// `hard_stop` is the Organization's setting now, not when the record was
// written (#1971). usage_records has no foreign key to organizations, so a
// record without its Organization counts as unprotected and can still alert.
const RECENT_QUOTA_UNVERIFIED_SQL = `
  SELECT CASE
           WHEN usage.operation = ANY($1::text[]) THEN usage.operation
           ELSE 'other'
         END AS operation,
         COALESCE(organization.hard_stop_on_quota, false) AS hard_stop,
         COUNT(*)::bigint AS unverified_count
  FROM usage_records AS usage
  LEFT JOIN organizations AS organization
    ON organization.id = usage.organization_id
  WHERE usage.metering_status = 'quota_unverified'
    AND usage.created_at > now() - INTERVAL '15 minutes'
  GROUP BY 1, 2
`;

function sampleFromRow(value: unknown): QuotaUnverifiedSample {
  const row = isRecord(value) ? value : {};
  const operation = row['operation'];
  const hardStop = row['hard_stop'];
  const count = safeNonNegativeCount(row['unverified_count']);
  if (
    typeof operation !== 'string' ||
    (operation !== 'other' && !isOperationId(operation)) ||
    typeof hardStop !== 'boolean' ||
    count === undefined
  ) {
    throw internalError('quota unverified metric row is invalid');
  }
  return { operation, hardStop, count };
}

export class PostgresQuotaUnverifiedRepository {
  constructor(private readonly client: PrismaMeteringClient) {}

  /** Every operation and hard stop pair, zero-filled, plus any `other` row. */
  async countRecent(): Promise<readonly QuotaUnverifiedSample[]> {
    const rows = await queryRawRows(
      this.client,
      RECENT_QUOTA_UNVERIFIED_SQL,
      [[...OPERATION_IDS]],
      {
        operation: 'pg/text@1',
        hard_stop: 'pg/bool@1',
        unverified_count: 'pg/int8@1',
      },
    );
    const samples = rows.map(sampleFromRow);
    return [
      ...OPERATION_IDS.flatMap((operation) =>
        [false, true].map((hardStop) => ({
          operation,
          hardStop,
          count:
            samples.find(
              (entry) =>
                entry.operation === operation && entry.hardStop === hardStop,
            )?.count ?? 0,
        })),
      ),
      ...samples.filter((entry) => entry.operation === 'other'),
    ];
  }
}
