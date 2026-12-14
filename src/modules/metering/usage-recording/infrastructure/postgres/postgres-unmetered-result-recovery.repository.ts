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
const CANDIDATES_SQL = `
  SELECT evidence, committed_at AS "committedAt"
  FROM (
    SELECT metering_evidence AS evidence, completed_at AS committed_at
    FROM idempotency_records
    WHERE state = 'completed'
      AND metering_evidence IS NOT NULL
      AND completed_at IS NOT NULL
    UNION ALL
    SELECT metering_evidence AS evidence, completed_at AS committed_at
    FROM speaking_grading_jobs
    WHERE status IN ('succeeded', 'failed')
      AND metering_evidence IS NOT NULL
      AND completed_at IS NOT NULL
  ) AS stored_results
  WHERE NOT EXISTS (
    SELECT 1 FROM usage_records
    WHERE request_id = stored_results.evidence->>'requestId'
  )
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
  WITH stored_results AS (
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
  ), unmetered AS (
    SELECT source, committed_at, expires_at,
           EXISTS (
             SELECT 1 FROM billing_month_closures AS closure
             WHERE closure.organization_id = stored_results.evidence->>'organizationId'
               AND closure.billing_month =
                   date_trunc('month', (stored_results.evidence->>'occurredAt')::timestamptz)::date
           ) AS closed_month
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
    const rows = await this.client.$queryRawUnsafe<readonly CandidateRow[]>(
      CANDIDATES_SQL,
      input.limit,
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
    const rows = await this.client.$queryRawUnsafe<
      readonly { readonly closed: boolean }[]
    >(CLOSED_MONTH_SQL, input.organizationId, input.occurredAt);
    return rows[0]?.closed ?? false;
  }

  async countUnmeteredByReason(now: Date): Promise<UnmeteredResultCounts> {
    const rows = await this.client.$queryRawUnsafe<readonly CountsRow[]>(
      UNMETERED_COUNTS_SQL,
      now,
    );
    const row = rows[0];
    return {
      closedMonth: count(row, 'closed_month_count'),
      expiringWithoutUsage: count(row, 'expiring_count'),
      writeFailedAfter1h: count(row, 'write_failed_count'),
    };
  }

  async withRecoveryLock<T>(run: () => Promise<T>): Promise<T | undefined> {
    return this.client.$transaction(async (transaction) => {
      const rows = await transaction.$queryRawUnsafe<
        readonly { readonly locked: boolean }[]
      >(RECOVERY_LOCK_SQL, 'aihub-unmetered-result-recovery');
      if (rows[0]?.locked !== true) return undefined;
      return run();
    });
  }
}
