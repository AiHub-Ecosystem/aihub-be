import { safeNonNegativeCount } from '@/common/counts/safe-non-negative-count';
import { internalError } from '@/common/errors/app-error';

import type {
  UnmeteredResultCandidate,
  UnmeteredResultCounts,
  UnmeteredResultRecoveryRepositoryPort,
} from '@/modules/metering/usage-recording/application/ports/unmetered-result-recovery-repository.port';
import type { PrismaMeteringClient } from '@/modules/metering/usage-recording/infrastructure/prisma-metering.client';

/**
 * The two stored-result sources of the recovery sweep (#510, ADR-0257):
 * completed idempotency records and Speaking grading jobs. A candidate is
 * a stored result carrying metering evidence whose original usage row is
 * still missing; the NOT EXISTS is keyed by the evidence's own request ID
 * (original, `<id>:background`, or job ID), so a non-billable replay row
 * under a different request never masks the missing original.
 */
import { queryRawRows } from '@/modules/persistence/persistence.module';
const STORED_RESULTS_SQL = `
    SELECT metering_evidence AS evidence,
           completed_at AS committed_at,
           expires_at,
           'idempotency' AS source
    FROM idempotency_records
    WHERE state = 'completed'
      AND metering_evidence IS NOT NULL
      AND completed_at IS NOT NULL
    UNION ALL
    SELECT metering_evidence AS evidence,
           completed_at AS committed_at,
           NULL::timestamptz AS expires_at,
           'speaking_job' AS source
    FROM speaking_grading_jobs
    WHERE status IN ('succeeded', 'failed')
      AND metering_evidence IS NOT NULL
      AND completed_at IS NOT NULL
`;

/**
 * Whether the evidence's billing month is closed for its Organization.
 * A close covers all of the Organization's operations at once (ADR-0097,
 * ADR-0151), so the predicate matches on Organization and month, not on
 * the per-operation closure rows.
 */
function closedMonthPredicate(alias: string): string {
  return `EXISTS (
    SELECT 1 FROM billing_month_closures AS closure
    WHERE closure.organization_id = ${alias}.evidence->>'organizationId'
      AND closure.billing_month =
          date_trunc('month', (${alias}.evidence->>'occurredAt')::timestamptz)::date
  )`;
}

/**
 * Candidates exclude closed months in SQL: those rows never leave the
 * candidate set, so fetching them would fill every batch and starve
 * newer recoverable rows behind them (reported by the gauge instead).
 */
const CANDIDATES_SQL = `
  SELECT evidence, committed_at AS "committedAt"
  FROM (${STORED_RESULTS_SQL}) AS stored_results
  WHERE NOT EXISTS (
    SELECT 1 FROM usage_records
    WHERE request_id = stored_results.evidence->>'requestId'
  )
    AND NOT ${closedMonthPredicate('stored_results')}
  ORDER BY committed_at ASC
  LIMIT $1
`;

const CLOSED_MONTH_SQL = `
  SELECT EXISTS (
    SELECT 1 FROM billing_month_closures
    WHERE organization_id = $1
      AND billing_month = date_trunc('month', $2::timestamptz)::date
  ) AS closed
`;

/**
 * Unrecoverable cases, one reason each, in precedence order: a closed
 * billing month first, then an idempotency record expiring within the
 * hour, then any write still missing an hour after the result committed.
 */
const UNMETERED_COUNTS_SQL = `
  WITH stored_results AS (${STORED_RESULTS_SQL}), unmetered AS (
    SELECT source, committed_at, expires_at,
           ${closedMonthPredicate('stored_results')} AS closed_month
    FROM stored_results
    WHERE NOT EXISTS (
      SELECT 1 FROM usage_records
      WHERE request_id = stored_results.evidence->>'requestId'
    )
  )
  SELECT
    count(*) FILTER (WHERE closed_month) AS closed_month_count,
    count(*) FILTER (
      WHERE NOT closed_month
        AND source = 'idempotency'
        AND expires_at > $1::timestamptz
        AND expires_at <= $1::timestamptz + INTERVAL '1 hour'
    ) AS expiring_count,
    count(*) FILTER (
      WHERE NOT closed_month
        AND NOT (
          source = 'idempotency'
          AND expires_at > $1::timestamptz
          AND expires_at <= $1::timestamptz + INTERVAL '1 hour'
        )
        AND committed_at < $1::timestamptz - INTERVAL '1 hour'
    ) AS write_failed_count
  FROM unmetered
`;

const RECOVERY_LOCK_SQL =
  'SELECT pg_try_advisory_xact_lock(hashtextextended($1, 0)) AS locked';

/**
 * The lock transaction only holds the advisory lock while the sweep runs
 * on other connections, so it needs far longer than Prisma's 5s
 * interactive-transaction default; expiring mid-sweep would silently
 * admit a second slot (ADR-0257: one slot per tick).
 */
const RECOVERY_LOCK_OPTIONS = { timeout: 120_000 } as const;

interface CandidateRow {
  readonly evidence: unknown;
  readonly committedAt: Date;
}

interface CountsRow {
  readonly closed_month_count: bigint;
  readonly expiring_count: bigint;
  readonly write_failed_count: bigint;
}

function count(row: CountsRow | undefined, field: keyof CountsRow): number {
  const value = safeNonNegativeCount(row?.[field]);
  if (value === undefined) {
    throw internalError('unmetered result count is invalid');
  }
  return value;
}

export class PostgresUnmeteredResultRecoveryRepository
  implements UnmeteredResultRecoveryRepositoryPort
{
  constructor(private readonly client: PrismaMeteringClient) {}

  async findCandidates(input: {
    readonly limit: number;
  }): Promise<readonly UnmeteredResultCandidate[]> {
    // arch-check: candidates SQL is assembled from the shared stored-results fragment above; every value stays a bound parameter
    const rows = await queryRawRows<CandidateRow>(
      this.client,
      CANDIDATES_SQL,
      [input.limit],
      { evidence: 'pg/jsonb@1', committedAt: 'pg/timestamptz-date@1' },
    );
    return rows.map((row) => ({
      evidence: row.evidence,
      committedAt: row.committedAt,
    }));
  }

  async isBillingMonthClosed(input: {
    readonly organizationId: string;
    readonly occurredAt: Date;
  }): Promise<boolean> {
    const rows = await queryRawRows<{ readonly closed: boolean }>(
      this.client,
      CLOSED_MONTH_SQL,
      [input.organizationId, input.occurredAt],
      { closed: 'pg/bool@1' },
    );
    return rows[0]?.closed ?? false;
  }

  async countUnmeteredByReason(now: Date): Promise<UnmeteredResultCounts> {
    // arch-check: counts SQL is assembled from the shared stored-results fragment above; every value stays a bound parameter
    const rows = await queryRawRows<CountsRow>(
      this.client,
      UNMETERED_COUNTS_SQL,
      [now],
      {
        closed_month_count: 'pg/int8@1',
        expiring_count: 'pg/int8@1',
        write_failed_count: 'pg/int8@1',
      },
    );
    const row = rows[0];
    return {
      closedMonth: count(row, 'closed_month_count'),
      expiringWithoutUsage: count(row, 'expiring_count'),
      writeFailedAfter1h: count(row, 'write_failed_count'),
    };
  }

  async withRecoveryLock<T>(run: () => Promise<T>): Promise<T | undefined> {
    return this.client.transaction(async (transaction) => {
      const rows = await queryRawRows<{ readonly locked: boolean }>(
        transaction,
        RECOVERY_LOCK_SQL,
        ['aihub-unmetered-result-recovery'],
        { locked: 'pg/bool@1' },
      );
      if (rows[0]?.locked !== true) return undefined;
      return run();
    }, RECOVERY_LOCK_OPTIONS);
  }
}
