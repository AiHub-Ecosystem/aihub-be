import { safeNonNegativeCount } from '@/common/counts/safe-non-negative-count';
import { internalError } from '@/common/errors/app-error';
import { asDate } from '@/common/postgres/row-readers';
import {
  type BillingActorSource,
  type BillingAdjustmentRecord,
  type BillingAdjustmentTarget,
  type BillingAdjustmentWriteResult,
  type BillingClosureRecord,
  type BillingIdentities,
  type BillingMonth,
  type BillingOrganizationTerms,
  type BillingSnapshot,
  type BillingStatementLine,
  type BillingStatementRepositoryPort,
  type BillingUsageRow,
  type NewBillingAdjustment,
  type ScopedBillingIdentities,
} from '@/modules/metering/billing/application/billing-statement';
import type { ListInternalApiKeyIds } from '@/modules/metering/billing/application/internal-api-keys.port';
import { PostgresBillingIdentityReader } from '@/modules/metering/billing/infrastructure/postgres-billing-identities';
import { billableRequestSql } from '@/modules/metering/usage-recording/infrastructure/postgres/billable-request-sql';
import type { PrismaMeteringClient } from '@/modules/metering/usage-recording/infrastructure/prisma-metering.client';
import {
  type PrismaTransactionClient,
  executeRaw,
  queryRawRows,
} from '@/modules/persistence/persistence.module';

import { CONTROL_PLANE_TRANSACTION_OPTIONS } from '@/modules/persistence/public/prisma-transaction-options';
import {
  existingAdjustment,
  target,
} from './postgres-billing-adjustment-mapping';

// Both month bounds, and every reason a request is not billed counted beside
// what is. Internal is resolved at statement time from the ids bound as $4:
// a key that no longer exists is not internal (#899).
export const BILLING_USAGE_SQL = `
  WITH scoped AS (
    SELECT
      u.organization_id,
      u.operation,
      u.outcome,
      u.billable_requests,
      u.environment,
      u.metering_status,
      u.billing_basis,
      (u.api_key_id = ANY($4::text[])) AS internal,
      d.request_id AS undelivered_request_id
    FROM usage_records AS u
    LEFT JOIN undelivered_responses AS d ON d.request_id = u.request_id
    WHERE u.created_at >= $1
      AND u.created_at < $2
      AND ($3::text IS NULL OR u.organization_id = $3)
  )
  SELECT
    organization_id,
    operation,
    COUNT(*) FILTER (WHERE ${billableRequestSql()}
      AND environment = 'production' AND NOT internal
      AND billing_basis = 'response')::bigint AS billable_responses,
    COUNT(*) FILTER (WHERE ${billableRequestSql()}
      AND environment = 'production' AND NOT internal
      AND billing_basis = 'background_completion')::bigint AS billable_background,
    COUNT(*) FILTER (WHERE ${billableRequestSql()}
      AND environment = 'production' AND NOT internal
      AND metering_status = 'quota_unverified')::bigint AS quota_unverified,
    COUNT(*) FILTER (WHERE ${billableRequestSql()}
      AND environment = 'production' AND NOT internal
      AND billing_basis = 'response'
      AND undelivered_request_id IS NOT NULL)::bigint AS billed_undelivered_requests,
    COUNT(*) FILTER (WHERE outcome = 'success'
      AND billable_requests = 0)::bigint AS excluded_replays,
    COUNT(*) FILTER (WHERE outcome <> 'success')::bigint AS excluded_failures,
    COUNT(*) FILTER (WHERE ${billableRequestSql()}
      AND environment = 'production' AND internal)::bigint AS excluded_internal,
    COUNT(*) FILTER (WHERE ${billableRequestSql()}
      AND environment <> 'production')::bigint AS excluded_non_production
  FROM scoped
  GROUP BY organization_id, operation
  ORDER BY organization_id, operation
`;

const ADJUSTMENTS_SQL = `
  SELECT id, organization_id, operation, requests, reason, corrects, actor,
         actor_source, created_at
  FROM billing_adjustments
  WHERE billing_month = $1::date
    AND ($2::text IS NULL OR organization_id = $2)
  ORDER BY organization_id, created_at, id
`;

const CLOSURES_SQL = `
  SELECT organization_id, operation, billable_requests, adjustment_requests,
         total_requests, closed_by, actor_source, closed_at
  FROM billing_month_closures
  WHERE billing_month = $1::date
    AND ($2::text IS NULL OR organization_id = $2)
  ORDER BY organization_id, operation
`;

// The quota and Hard stop in force now cap this statement (ADR-0260); a
// mid-month change stays with #1125.
const ORGANIZATION_TERMS_SQL = `
  SELECT id, monthly_request_quota, hard_stop_on_quota
  FROM organizations
  WHERE $1::text IS NULL OR id = $1
  ORDER BY id
`;

function count(value: unknown, field: string): number {
  const parsed = safeNonNegativeCount(value);
  if (parsed === undefined) {
    throw internalError(`billing field ${field} is invalid`);
  }
  return parsed;
}

/**
 * An adjustment, and the closure totals it feeds, may be negative: a credit
 * removes billed requests (migration 0039 only refuses zero). So these fields
 * take any safe integer instead of the non-negative count decode.
 */
function signedCount(value: unknown, field: string): number {
  const parsed =
    typeof value === 'bigint'
      ? Number(value)
      : typeof value === 'number'
        ? value
        : typeof value === 'string' && /^-?\d+$/u.test(value)
          ? Number(value)
          : Number.NaN;
  if (!Number.isSafeInteger(parsed)) {
    throw internalError(`billing field ${field} is invalid`);
  }
  return parsed;
}

function text(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw internalError(`billing field ${field} is invalid`);
  }
  return value;
}

function actorSource(value: unknown): BillingActorSource {
  if (
    value === 'authenticated_user' ||
    value === 'self_declared_operator' ||
    value === 'legacy_unknown'
  ) {
    return value;
  }
  throw internalError('billing field actor_source is invalid');
}

function date(value: unknown, field: string): Date {
  const parsed = asDate(value);
  if (parsed === undefined) {
    throw internalError(`billing field ${field} is invalid`);
  }
  return parsed;
}

function storedTarget(
  value: BillingAdjustmentTarget,
): { request_ids: string[] } | { period: { from: string; to: string } } {
  return 'requestIds' in value
    ? { request_ids: [...value.requestIds] }
    : { period: { from: value.period.from, to: value.period.to } };
}

function monthDate(month: BillingMonth): string {
  return month.from.toISOString().slice(0, 10);
}

type Reader = Pick<PrismaTransactionClient, 'raw' | 'query'>;

// Close and adjustment serialize on this lock per Organization and month
// (#999). Both run READ COMMITTED: each statement after the lock sees what the
// lock's previous holder committed. A REPEATABLE READ transaction would fix its
// snapshot at the lock statement itself, before the wait, and read stale rows.
// Prisma's query path cannot deserialize PostgreSQL's void result, hence
// `$executeRawUnsafe`.
export const BILLING_MONTH_LOCK_SQL =
  'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))';

function billingMonthLockKey(
  organizationId: string,
  month: BillingMonth,
): string {
  return `${organizationId}:billing-month:${month.label}`;
}

async function lockBillingMonth(
  transaction: PrismaTransactionClient,
  organizationId: string,
  month: BillingMonth,
): Promise<void> {
  await executeRaw(transaction, BILLING_MONTH_LOCK_SQL, [
    billingMonthLockKey(organizationId, month),
  ]);
}

const ADJUSTMENT_TRANSACTION_OPTIONS = {
  ...CONTROL_PLANE_TRANSACTION_OPTIONS,
  isolationLevel: 'ReadCommitted',
} as const;

// A close and a statement scan a month of usage, which a control-plane write
// does not, so they get a longer timeout.
const CLOSE_TRANSACTION_OPTIONS = {
  timeout: 120_000,
  isolationLevel: 'ReadCommitted',
} as const;

// The default isolation level reads each statement from a fresh snapshot, so
// the three reads of a statement need REPEATABLE READ to share one.
const SNAPSHOT_TRANSACTION_OPTIONS = {
  ...CLOSE_TRANSACTION_OPTIONS,
  isolationLevel: 'RepeatableRead',
} as const;

async function readUsage(
  reader: Reader,
  month: BillingMonth,
  organizationId: string | undefined,
  internalApiKeyIds: readonly string[],
): Promise<readonly BillingUsageRow[]> {
  const rows = await queryRawRows(
    reader,
    BILLING_USAGE_SQL,
    [month.from, month.to, organizationId ?? null, [...internalApiKeyIds]],
    {
      organization_id: 'pg/text@1',
      operation: 'pg/text@1',
      billable_responses: 'pg/int8@1',
      billable_background: 'pg/int8@1',
      quota_unverified: 'pg/int8@1',
      billed_undelivered_requests: 'pg/int8@1',
      excluded_replays: 'pg/int8@1',
      excluded_failures: 'pg/int8@1',
      excluded_internal: 'pg/int8@1',
      excluded_non_production: 'pg/int8@1',
    },
  );
  return rows.map((row) => ({
    organizationId: text(row['organization_id'], 'organization_id'),
    operation: text(row['operation'], 'operation'),
    billableResponses: count(row['billable_responses'], 'billable_responses'),
    billableBackgroundCompletions: count(
      row['billable_background'],
      'billable_background',
    ),
    billedUndeliveredRequests: count(
      row['billed_undelivered_requests'],
      'billed_undelivered_requests',
    ),
    quotaUnverified: count(row['quota_unverified'], 'quota_unverified'),
    excludedReplays: count(row['excluded_replays'], 'excluded_replays'),
    excludedFailures: count(row['excluded_failures'], 'excluded_failures'),
    excludedInternal: count(row['excluded_internal'], 'excluded_internal'),
    excludedNonProduction: count(
      row['excluded_non_production'],
      'excluded_non_production',
    ),
  }));
}

async function readAdjustments(
  reader: Reader,
  month: BillingMonth,
  organizationId: string | undefined,
): Promise<readonly BillingAdjustmentRecord[]> {
  const rows = await queryRawRows(
    reader,
    ADJUSTMENTS_SQL,
    [monthDate(month), organizationId ?? null],
    {
      id: 'pg/text@1',
      organization_id: 'pg/text@1',
      operation: 'pg/text@1',
      requests: 'pg/int4@1',
      reason: 'pg/text@1',
      corrects: 'pg/jsonb@1',
      actor: 'pg/text@1',
      actor_source: 'pg/text@1',
      created_at: 'pg/timestamptz-date@1',
    },
  );
  return rows.map((row) => ({
    id: text(row['id'], 'id'),
    organizationId: text(row['organization_id'], 'organization_id'),
    operation: text(row['operation'], 'operation'),
    requests: signedCount(row['requests'], 'requests'),
    reason: text(row['reason'], 'reason'),
    corrects: target(row['corrects']),
    actor: text(row['actor'], 'actor'),
    actorSource: actorSource(row['actor_source']),
    createdAt: date(row['created_at'], 'created_at'),
  }));
}

async function readClosures(
  reader: Reader,
  month: BillingMonth,
  organizationId: string | undefined,
): Promise<readonly BillingClosureRecord[]> {
  const rows = await queryRawRows(
    reader,
    CLOSURES_SQL,
    [monthDate(month), organizationId ?? null],
    {
      organization_id: 'pg/text@1',
      operation: 'pg/text@1',
      billable_requests: 'pg/int4@1',
      adjustment_requests: 'pg/int4@1',
      total_requests: 'pg/int4@1',
      closed_by: 'pg/text@1',
      actor_source: 'pg/text@1',
      closed_at: 'pg/timestamptz-date@1',
    },
  );
  return rows.map((row) => ({
    organizationId: text(row['organization_id'], 'organization_id'),
    operation: text(row['operation'], 'operation'),
    billableRequests: count(row['billable_requests'], 'billable_requests'),
    adjustmentRequests: signedCount(
      row['adjustment_requests'],
      'adjustment_requests',
    ),
    totalRequests: signedCount(row['total_requests'], 'total_requests'),
    closedBy: text(row['closed_by'], 'closed_by'),
    actorSource: actorSource(row['actor_source']),
    closedAt: date(row['closed_at'], 'closed_at'),
  }));
}

async function readOrganizationTerms(
  reader: Reader,
  organizationId: string | undefined,
): Promise<readonly BillingOrganizationTerms[]> {
  const rows = await queryRawRows(
    reader,
    ORGANIZATION_TERMS_SQL,
    [organizationId ?? null],
    {
      id: 'pg/text@1',
      monthly_request_quota: { codecId: 'pg/int4@1', nullable: true },
      hard_stop_on_quota: 'pg/bool@1',
    },
  );
  return rows.map((row) => {
    const quota = row['monthly_request_quota'];
    const hardStop = row['hard_stop_on_quota'];
    if (typeof hardStop !== 'boolean') {
      throw internalError('billing field hard_stop_on_quota is invalid');
    }
    return {
      organizationId: text(row['id'], 'id'),
      monthlyRequestQuota:
        quota === null ? null : count(quota, 'monthly_request_quota'),
      hardStopOnQuota: hardStop,
    };
  });
}

// One connection runs the reads in turn, so no `Promise.all` here.
async function readSnapshot(
  reader: Reader,
  month: BillingMonth,
  organizationId: string | undefined,
  internalApiKeyIds: readonly string[],
): Promise<BillingSnapshot> {
  const usage = await readUsage(
    reader,
    month,
    organizationId,
    internalApiKeyIds,
  );
  const adjustments = await readAdjustments(reader, month, organizationId);
  const closures = await readClosures(reader, month, organizationId);
  const organizations = await readOrganizationTerms(reader, organizationId);
  return { usage, adjustments, closures, organizations };
}

export class PostgresBillingStatementRepository
  implements BillingStatementRepositoryPort
{
  constructor(
    private readonly client: PrismaMeteringClient,
    private readonly listInternalApiKeyIds: ListInternalApiKeyIds<PrismaTransactionClient>,
  ) {}

  async snapshot(
    month: BillingMonth,
    organizationId: string | undefined,
  ): Promise<BillingSnapshot> {
    return this.client.transaction(async (transaction) => {
      const internalApiKeyIds = await this.listInternalApiKeyIds(transaction);
      return readSnapshot(
        transaction,
        month,
        organizationId,
        internalApiKeyIds,
      );
    }, SNAPSHOT_TRANSACTION_OPTIONS);
  }

  async closeMonth(
    month: BillingMonth,
    organizationId: string,
    actor: string,
    decide: (snapshot: BillingSnapshot) => readonly BillingStatementLine[],
    guard?: (identities: ScopedBillingIdentities) => Promise<void>,
  ): Promise<void> {
    // One transaction: a month is closed for an Organization with all of its
    // operations or not at all. The primary key refuses a second close. Under
    // the lock, no adjustment or second close for this Organization and month
    // can commit, so the adjustments and closures read here are the ones the
    // closure is written beside. Usage writers take no lock and READ COMMITTED
    // gives each read its own snapshot, so a usage row committed after the
    // usage read is a later difference (ADR-0151, #759).
    await this.client.transaction(async (transaction) => {
      await lockBillingMonth(transaction, organizationId, month);
      if (guard !== undefined) {
        await guard({
          ...(await new PostgresBillingIdentityReader(transaction).read({
            organizationId,
            month: month.label,
          })),
          scope: { organizationId, month: month.label },
        });
      }
      const internalApiKeyIds = await this.listInternalApiKeyIds(transaction);
      const lines = decide(
        await readSnapshot(
          transaction,
          month,
          organizationId,
          internalApiKeyIds,
        ),
      );
      if (lines.length === 0) {
        return;
      }
      await transaction.orm.public.BillingMonthClosure.createAll(
        lines.map((line) => ({
          organizationId: line.organizationId,
          billingMonth: monthDate(month),
          operation: line.operation,
          billableRequests: line.billableRequests,
          adjustmentRequests: line.adjustmentRequests,
          totalRequests: line.totalRequests,
          closedBy: actor,
          actorSource: 'self_declared_operator',
        })),
      );
    }, CLOSE_TRANSACTION_OPTIONS);
  }

  async addAdjustment(
    input: NewBillingAdjustment,
    guard?: (identities: ScopedBillingIdentities) => Promise<void>,
  ): Promise<BillingAdjustmentWriteResult> {
    // The closed-month check and the insert hold the lock a close takes before
    // it reads totals, so an adjustment is either in the closed totals or
    // refused because the month is closed (#999).
    return this.client.transaction(async (transaction) => {
      await lockBillingMonth(transaction, input.organizationId, input.month);
      if (guard !== undefined) {
        await guard({
          ...(await new PostgresBillingIdentityReader(transaction).read({
            organizationId: input.organizationId,
            month: input.month.label,
          })),
          scope: {
            organizationId: input.organizationId,
            month: input.month.label,
          },
        });
      }
      const existing = await transaction.orm.public.BillingAdjustment.where({
        id: input.id,
      }).first();
      if (existing !== null) {
        return {
          status: 'existing' as const,
          adjustment: existingAdjustment(existing),
        };
      }
      const { count: closed } =
        await transaction.orm.public.BillingMonthClosure.where({
          organizationId: input.organizationId,
          billingMonth: monthDate(input.month),
        }).aggregate((aggregate) => ({ count: aggregate.count() }));
      if (closed > 0) {
        return { status: 'month_closed' as const };
      }
      const created =
        await transaction.orm.public.BillingAdjustment.createAndCount(
          [
            {
              id: input.id,
              organizationId: input.organizationId,
              billingMonth: monthDate(input.month),
              operation: input.operation,
              requests: input.requests,
              reason: input.reason,
              corrects: storedTarget(input.corrects),
              actor: input.actor,
              actorSource: 'self_declared_operator',
            },
          ],
          { onConflict: 'skip' },
        );
      if (created > 0) {
        return { status: 'created' as const, adjustment: input };
      }
      const duplicate = await transaction.orm.public.BillingAdjustment.where({
        id: input.id,
      }).first();
      if (duplicate === null) {
        throw internalError(
          'billing adjustment identity conflict could not be read',
        );
      }
      return {
        status: 'existing' as const,
        adjustment: existingAdjustment(duplicate),
      };
    }, ADJUSTMENT_TRANSACTION_OPTIONS);
  }

  async readBillingIdentities(): Promise<BillingIdentities> {
    return new PostgresBillingIdentityReader(this.client).read();
  }

  async close(): Promise<void> {
    await this.client.close();
  }
}
