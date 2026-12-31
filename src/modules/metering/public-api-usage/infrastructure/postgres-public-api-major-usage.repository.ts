import { safeNonNegativeCount } from '@/common/counts/safe-non-negative-count';
import {
  type AihubEnvironment,
  isAihubEnvironment,
} from '@/common/request-context/aihub-environment';
import type {
  PublicApiMajorCollectorRow,
  PublicApiMajorUsageDroppedInterval,
} from '@/modules/metering/public-api-usage/application/public-api-major-coverage';
import {
  type PublicApiMajorOrganizationRow,
  type PublicApiMajorSnapshot,
  type PublicApiMajorTotalRow,
  type PublicApiMajorUnattributedTotalRow,
  type PublicApiMajorUsageRepositoryPort,
  type PublicApiMajorUsageWrite,
  type PublicApiMajorWindow,
} from '@/modules/metering/public-api-usage/application/public-api-major-usage';
import type { PrismaMeteringClient } from '@/modules/metering/usage-recording/infrastructure/prisma-metering.client';
import {
  type PostgresRawParameter,
  type PostgresRawRow,
  type PostgresRawValue,
  type RawRowCodecs,
  executeRaw,
  queryRawRows,
} from '@/modules/persistence/persistence.module';

export const PUBLIC_API_MAJOR_ADD_SQL = `
  INSERT INTO public_api_major_usage
    (usage_day, environment, major, organization_id,
     request_count, failure_count, last_seen_at)
  SELECT t.usage_day, $1, t.major, t.organization_id,
         t.request_count, t.failure_count, t.last_seen_at
  FROM unnest(
    $2::date[], $3::integer[], $4::text[],
    $5::bigint[], $6::bigint[], $7::timestamptz[]
  ) AS t(usage_day, major, organization_id,
         request_count, failure_count, last_seen_at)
  ON CONFLICT (usage_day, environment, major, organization_id) DO UPDATE SET
    request_count = public_api_major_usage.request_count + EXCLUDED.request_count,
    failure_count = public_api_major_usage.failure_count + EXCLUDED.failure_count,
    last_seen_at = GREATEST(public_api_major_usage.last_seen_at, EXCLUDED.last_seen_at)
`;

export const PUBLIC_API_MAJOR_UNATTRIBUTED_ADD_SQL = `
  INSERT INTO public_api_major_unattributed_usage
    (usage_day, environment, major, caller_kind, request_count, failure_count)
  SELECT t.usage_day, $1, t.major, t.caller_kind, t.request_count, t.failure_count
  FROM unnest($2::date[], $3::integer[], $4::text[], $5::bigint[], $6::bigint[])
    AS t(usage_day, major, caller_kind, request_count, failure_count)
  ON CONFLICT (usage_day, environment, major, caller_kind) DO UPDATE SET
    request_count = public_api_major_unattributed_usage.request_count + EXCLUDED.request_count,
    failure_count = public_api_major_unattributed_usage.failure_count + EXCLUDED.failure_count
`;

// Coverage only moves forward, and a clean stop, once recorded, stays. A write
// numbered at or below the process's applied one was committed before: no row
// comes back, and its counts are not added again.
export const PUBLIC_API_MAJOR_COVERAGE_ADD_SQL = `
  INSERT INTO public_api_major_usage_coverage
    (process_id, environment, started_at, covered_through, stopped_cleanly_at,
     applied_batch)
  VALUES ($1::uuid, $2, $3, $4, $5, $6)
  ON CONFLICT (process_id) DO UPDATE SET
    covered_through = GREATEST(public_api_major_usage_coverage.covered_through, EXCLUDED.covered_through),
    stopped_cleanly_at = COALESCE(public_api_major_usage_coverage.stopped_cleanly_at, EXCLUDED.stopped_cleanly_at),
    applied_batch = EXCLUDED.applied_batch
  WHERE public_api_major_usage_coverage.applied_batch < EXCLUDED.applied_batch
  RETURNING applied_batch
`;

export const PUBLIC_API_MAJOR_DROPPED_INTERVAL_ADD_SQL = `
  INSERT INTO public_api_major_usage_dropped_interval
    (process_id, batch, environment, dropped_from, dropped_through)
  VALUES ($1::uuid, $2, $3, $4, $5)
`;

// Must be the transaction's first statement: every read after it sees one
// snapshot, and `as_of` names the moment the report describes.
const SNAPSHOT_TRANSACTION_SQL =
  'SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY';

const AS_OF_SQL = 'SELECT clock_timestamp() AS as_of';

export const PUBLIC_API_MAJOR_TOTALS_SQL = `
  SELECT
    environment,
    major,
    SUM(request_count)::bigint AS request_count,
    SUM(failure_count)::bigint AS failure_count,
    COALESCE(SUM(request_count) FILTER (WHERE organization_id = ''), 0)::bigint
      AS unattributed_count,
    COALESCE(SUM(failure_count) FILTER (WHERE organization_id = ''), 0)::bigint
      AS unattributed_failure_count
  FROM public_api_major_usage
  WHERE usage_day >= $1::date AND usage_day < $2::date
  GROUP BY environment, major
`;

export const PUBLIC_API_MAJOR_ORGANIZATIONS_SQL = `
  SELECT
    environment,
    major,
    organization_id,
    SUM(request_count)::bigint AS request_count,
    MAX(last_seen_at) AS last_seen_at
  FROM public_api_major_usage
  WHERE usage_day >= $1::date AND usage_day < $2::date
    AND organization_id <> ''
  GROUP BY environment, major, organization_id
`;

export const PUBLIC_API_MAJOR_COVERAGE_SQL = `
  SELECT MIN(usage_day)::text AS coverage_start_day FROM public_api_major_usage
`;

export const PUBLIC_API_MAJOR_UNATTRIBUTED_SQL = `
  SELECT
    environment,
    major,
    caller_kind,
    SUM(request_count)::bigint AS request_count,
    SUM(failure_count)::bigint AS failure_count
  FROM public_api_major_unattributed_usage
  WHERE usage_day >= $1::date AND usage_day < $2::date
  GROUP BY environment, major, caller_kind
`;

// Every process whose collection overlaps the window. One that ended before
// the window starts cannot cover any of it.
export const PUBLIC_API_MAJOR_COLLECTORS_SQL = `
  SELECT environment, started_at, covered_through, stopped_cleanly_at
  FROM public_api_major_usage_coverage
  WHERE started_at < $2::date AND covered_through >= $1::date
`;

export const PUBLIC_API_MAJOR_DROPPED_INTERVALS_SQL = `
  SELECT environment, dropped_from, dropped_through
  FROM public_api_major_usage_dropped_interval
  WHERE dropped_from < $2::date AND dropped_through >= $1::date
`;

export class PublicApiMajorSnapshotError extends Error {
  constructor() {
    super('public API major usage row is invalid');
  }
}

function count(value: PostgresRawValue | undefined): number {
  const parsed = safeNonNegativeCount(value);
  if (parsed === undefined) {
    throw new PublicApiMajorSnapshotError();
  }
  return parsed;
}

function text(value: PostgresRawValue | undefined): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new PublicApiMajorSnapshotError();
  }
  return value;
}

function environment(value: PostgresRawValue | undefined): AihubEnvironment {
  if (!isAihubEnvironment(value)) {
    throw new PublicApiMajorSnapshotError();
  }
  return value;
}

function totalFromRow(row: PostgresRawRow): PublicApiMajorTotalRow {
  return {
    environment: environment(row['environment']),
    major: count(row['major']),
    requestCount: count(row['request_count']),
    failureCount: count(row['failure_count']),
    unattributedCount: count(row['unattributed_count']),
    unattributedFailureCount: count(row['unattributed_failure_count']),
  };
}

function organizationFromRow(
  row: PostgresRawRow,
): PublicApiMajorOrganizationRow {
  if (!(row['last_seen_at'] instanceof Date)) {
    throw new PublicApiMajorSnapshotError();
  }
  return {
    environment: environment(row['environment']),
    major: count(row['major']),
    organizationId: text(row['organization_id']),
    requestCount: count(row['request_count']),
    lastSeenAt: row['last_seen_at'],
  };
}

function unattributedFromRow(
  row: PostgresRawRow,
): PublicApiMajorUnattributedTotalRow {
  return {
    environment: environment(row['environment']),
    major: count(row['major']),
    callerKind: text(row['caller_kind']),
    requestCount: count(row['request_count']),
    failureCount: count(row['failure_count']),
  };
}

function collectorFromRow(row: PostgresRawRow): PublicApiMajorCollectorRow {
  if (
    !(row['started_at'] instanceof Date) ||
    !(row['covered_through'] instanceof Date) ||
    !(
      row['stopped_cleanly_at'] === null ||
      row['stopped_cleanly_at'] instanceof Date
    )
  ) {
    throw new PublicApiMajorSnapshotError();
  }
  return {
    environment: environment(row['environment']),
    startedAt: row['started_at'],
    coveredThrough: row['covered_through'],
    stoppedCleanlyAt:
      row['stopped_cleanly_at'] instanceof Date
        ? row['stopped_cleanly_at']
        : null,
  };
}

function droppedIntervalFromRow(
  row: PostgresRawRow,
): PublicApiMajorUsageDroppedInterval {
  if (
    !(row['dropped_from'] instanceof Date) ||
    !(row['dropped_through'] instanceof Date)
  ) {
    throw new PublicApiMajorSnapshotError();
  }
  return {
    environment: environment(row['environment']),
    droppedFrom: row['dropped_from'],
    droppedThrough: row['dropped_through'],
  };
}

export class PostgresPublicApiMajorUsageRepository
  implements PublicApiMajorUsageRepositoryPort
{
  constructor(private readonly client: PrismaMeteringClient) {}

  async add(
    environment: AihubEnvironment,
    write: PublicApiMajorUsageWrite,
  ): Promise<void> {
    const { rows, unattributed, collector } = write;
    await this.client.transaction(async (transaction) => {
      const applied = await queryRawRows<{ readonly applied_batch: number }>(
        transaction,
        PUBLIC_API_MAJOR_COVERAGE_ADD_SQL,
        [
          collector.processId,
          environment,
          collector.startedAt,
          write.coveredThrough,
          write.stoppedCleanly ? write.coveredThrough : null,
          write.batch,
        ],
        { applied_batch: 'pg/int8@1' },
      );
      if (applied.length === 0) {
        return;
      }
      if (write.dropped !== null) {
        await executeRaw(
          transaction,
          PUBLIC_API_MAJOR_DROPPED_INTERVAL_ADD_SQL,
          [
            collector.processId,
            write.batch,
            environment,
            write.dropped.from,
            write.dropped.through,
          ],
        );
      }
      if (rows.length > 0) {
        await executeRaw(transaction, PUBLIC_API_MAJOR_ADD_SQL, [
          environment,
          rows.map((row) => row.usageDay),
          rows.map((row) => row.major),
          rows.map((row) => row.organizationId ?? ''),
          rows.map((row) => row.requestCount),
          rows.map((row) => row.failureCount),
          rows.map((row) => row.lastSeenAt),
        ]);
      }
      if (unattributed.length > 0) {
        await executeRaw(transaction, PUBLIC_API_MAJOR_UNATTRIBUTED_ADD_SQL, [
          environment,
          unattributed.map((row) => row.usageDay),
          unattributed.map((row) => row.major),
          unattributed.map((row) => row.callerKind),
          unattributed.map((row) => row.requestCount),
          unattributed.map((row) => row.failureCount),
        ]);
      }
    });
  }

  async snapshot(
    window: PublicApiMajorWindow,
  ): Promise<PublicApiMajorSnapshot> {
    return this.client.transaction(async (transaction) => {
      await executeRaw(transaction, SNAPSHOT_TRANSACTION_SQL, []);
      const read = async (
        sql: string,
        values: readonly PostgresRawParameter[],
        returnsRow: RawRowCodecs,
      ): Promise<readonly PostgresRawRow[]> =>
        queryRawRows(transaction, sql, values, returnsRow); // arch-check: local reader receives only module SQL constants
      const [asOf] = await read(AS_OF_SQL, [], {
        as_of: 'pg/timestamptz-date@1',
      });
      const totals = await read(
        PUBLIC_API_MAJOR_TOTALS_SQL,
        [window.fromDay, window.toDay],
        {
          environment: 'pg/text@1',
          major: 'pg/int4@1',
          request_count: 'pg/int8@1',
          failure_count: 'pg/int8@1',
          unattributed_count: 'pg/int8@1',
          unattributed_failure_count: 'pg/int8@1',
        },
      );
      const organizations = await read(
        PUBLIC_API_MAJOR_ORGANIZATIONS_SQL,
        [window.fromDay, window.toDay],
        {
          environment: 'pg/text@1',
          major: 'pg/int4@1',
          organization_id: 'pg/text@1',
          request_count: 'pg/int8@1',
          last_seen_at: 'pg/timestamptz-date@1',
        },
      );
      const unattributed = await read(
        PUBLIC_API_MAJOR_UNATTRIBUTED_SQL,
        [window.fromDay, window.toDay],
        {
          environment: 'pg/text@1',
          major: 'pg/int4@1',
          caller_kind: 'pg/text@1',
          request_count: 'pg/int8@1',
          failure_count: 'pg/int8@1',
        },
      );
      const collectors = await read(
        PUBLIC_API_MAJOR_COLLECTORS_SQL,
        [window.fromDay, window.toDay],
        {
          environment: 'pg/text@1',
          started_at: 'pg/timestamptz-date@1',
          covered_through: 'pg/timestamptz-date@1',
          stopped_cleanly_at: {
            codecId: 'pg/timestamptz-date@1',
            nullable: true,
          },
        },
      );
      const droppedIntervals = await read(
        PUBLIC_API_MAJOR_DROPPED_INTERVALS_SQL,
        [window.fromDay, window.toDay],
        {
          environment: 'pg/text@1',
          dropped_from: 'pg/timestamptz-date@1',
          dropped_through: 'pg/timestamptz-date@1',
        },
      );
      const [start] = await read(PUBLIC_API_MAJOR_COVERAGE_SQL, [], {
        coverage_start_day: { codecId: 'pg/text@1', nullable: true },
      });
      if (!(asOf?.['as_of'] instanceof Date)) {
        throw new PublicApiMajorSnapshotError();
      }
      return {
        asOf: asOf['as_of'],
        coverageStartDay:
          typeof start?.['coverage_start_day'] === 'string'
            ? start['coverage_start_day']
            : undefined,
        totals: totals.map(totalFromRow),
        organizations: organizations.map(organizationFromRow),
        unattributed: unattributed.map(unattributedFromRow),
        collectors: collectors.map(collectorFromRow),
        droppedIntervals: droppedIntervals.map(droppedIntervalFromRow),
      };
    });
  }

  async close(): Promise<void> {
    await this.client.close();
  }
}
