import { randomUUID } from 'node:crypto';
import { internalError } from '@/common/errors/app-error';

import type { OnModuleDestroy } from '@nestjs/common';

import {
  OPERATION_IDS,
  isOperationId,
} from '@/catalog/operations/operation-id';
import { safeNonNegativeCount } from '@/common/counts/safe-non-negative-count';
import { isRecord } from '@/common/is-record';
import type {
  DispatchAttemptDrainPort,
  DispatchAttemptOutcome,
  DispatchAttemptRecordPort,
  DispatchAttemptStart,
} from '@/modules/metering/usage-recording/application/ports/dispatch-attempt-record.port';
import type { DispatchAttemptUnresolvedSample } from '@/modules/metering/usage-recording/infrastructure/dispatch-attempt-metrics';
import type { PrismaMeteringClient } from '@/modules/metering/usage-recording/infrastructure/prisma-metering.client';
import { organizationTransaction } from '@/modules/persistence/persistence.module';

// The deadline is stamped with the database's own clock, so the evidence does
// not depend on this process's clock or on how long the request waited to start.
const INSERT_DISPATCH_ATTEMPT_SQL = `
  INSERT INTO dispatch_attempts (
    attempt_id,
    request_id,
    organization_id,
    operation,
    environment,
    created_at,
    unknown_after
  )
  SELECT $1, $2, $3, $4, $5, created_at,
         created_at + ($6::bigint * 2 * INTERVAL '1 millisecond')
  FROM (SELECT clock_timestamp() AS created_at) AS dispatch_clock
`;

const UNRESOLVED_DISPATCH_ATTEMPTS_SQL = `
  SELECT CASE
           WHEN attempt.operation = ANY($1::text[]) THEN attempt.operation
           ELSE 'other'
         END AS operation,
         COUNT(*)::bigint AS unresolved_count
  FROM dispatch_attempts AS attempt
  WHERE attempt.unknown_after < clock_timestamp()
    AND (attempt.outcome IS NULL OR attempt.outcome = 'outcome_unknown')
    AND NOT EXISTS (
      SELECT 1
      FROM usage_records AS usage
      WHERE usage.request_id = attempt.request_id
        AND usage.error_code IS DISTINCT FROM 'AI_SERVICE_TIMEOUT'
    )
  GROUP BY 1
`;

const POTENTIALLY_SENDING_DISPATCH_ATTEMPTS_SQL = `
  SELECT COUNT(*)::bigint AS count
  FROM dispatch_attempts
  WHERE operation = $1
    AND environment = $2
    AND (outcome IS NULL OR outcome = 'outcome_unknown')
    AND settled_at IS NULL
`;

function countFromRow(value: unknown): DispatchAttemptUnresolvedSample {
  if (!isRecord(value) || typeof value['operation'] !== 'string') {
    throw internalError('dispatch attempt metric row is invalid');
  }
  const count = safeNonNegativeCount(value['unresolved_count']);
  if (
    (!isOperationId(value['operation']) && value['operation'] !== 'other') ||
    count === undefined
  ) {
    throw internalError('dispatch attempt metric row is invalid');
  }
  return { operation: value['operation'], count };
}

interface DispatchAttemptUnresolvedRow {
  readonly operation: string;
  readonly unresolved_count: bigint;
}

interface PotentiallySendingDispatchAttemptCountRow {
  readonly count: bigint;
}

export class PostgresDispatchAttemptRepository
  implements
    DispatchAttemptRecordPort,
    DispatchAttemptDrainPort,
    OnModuleDestroy
{
  constructor(private readonly client: PrismaMeteringClient) {}

  async beginAttempt(input: DispatchAttemptStart): Promise<string> {
    const attemptId = randomUUID();
    await organizationTransaction(
      this.client,
      input.organizationId,
      async (transaction) =>
        transaction.$executeRawUnsafe(
          INSERT_DISPATCH_ATTEMPT_SQL,
          attemptId,
          input.requestId,
          input.organizationId,
          input.operation,
          input.environment,
          input.operationTimeoutMs,
        ),
    );
    return attemptId;
  }

  async recordOutcome(
    organizationId: string,
    attemptId: string,
    outcome: DispatchAttemptOutcome,
  ): Promise<void> {
    await organizationTransaction(
      this.client,
      organizationId,
      async (transaction) => {
        // Once: an outcome already recorded is never overwritten. The same
        // update stamps settlement: the owning invocation recorded the
        // outcome only after this attempt's send settled, so it can never
        // initiate another send from this attempt (#2346). Settlement is a
        // lifecycle fact, separate from the provider outcome it accompanies;
        // an `outcome_unknown` row keeps its ambiguous provider evidence.
        await transaction.dispatchAttempt.updateMany({
          where: { attemptId, organizationId, outcome: null },
          data: { outcome, settledAt: new Date() },
        });
      },
    );
  }

  async getPotentiallySendingCount(
    operation: DispatchAttemptStart['operation'],
    environment: DispatchAttemptStart['environment'],
  ): Promise<number> {
    const rows = await this.client.$queryRawUnsafe<
      readonly PotentiallySendingDispatchAttemptCountRow[]
    >(POTENTIALLY_SENDING_DISPATCH_ATTEMPTS_SQL, operation, environment);
    const count = safeNonNegativeCount(rows[0]?.count);
    if (count === undefined) {
      throw internalError('dispatch attempt drain count is invalid');
    }
    return count;
  }

  async getUnresolvedByOperation(): Promise<
    readonly DispatchAttemptUnresolvedSample[]
  > {
    const rows = await this.client.$queryRawUnsafe<
      readonly DispatchAttemptUnresolvedRow[]
    >(UNRESOLVED_DISPATCH_ATTEMPTS_SQL, [...OPERATION_IDS]);
    const counts = new Map(
      rows.map(countFromRow).map(({ operation, count }) => [operation, count]),
    );
    const otherCount = counts.get('other');
    return [
      ...OPERATION_IDS.map((operation) => ({
        operation,
        count: counts.get(operation) ?? 0,
      })),
      ...(otherCount === undefined
        ? []
        : [{ operation: 'other' as const, count: otherCount }]),
    ];
  }

  async close(): Promise<void> {
    await this.client.close?.();
  }

  async onModuleDestroy(): Promise<void> {
    await this.close();
  }
}
