import { internalError } from '@/common/errors/app-error';
import type {
  BillingIdentityReader,
  BillingIdentityScope,
} from '@/modules/metering/billing/application/billing-identity.port';
import type { BillingIdentities } from '@/modules/metering/billing/application/billing-statement';
import {
  type PrismaClient,
  queryRawRows,
} from '@/modules/persistence/persistence.module';

/**
 * The closure/adjustment identity reads, owned here because billing owns the
 * two tables and their SQL (#2440, ADR-0232). Scoped to one Organization and
 * month when a scope is given, so a close or adjustment guard compares only
 * what its month lock covers (ADR-0275); no scope serves the read-only
 * whole-baseline check.
 */
export const BILLING_IDENTITIES_CLOSURES_SQL = `
  SELECT organization_id, to_char(billing_month, 'YYYY-MM') AS month, operation,
         billable_requests, adjustment_requests, total_requests, closed_by,
         actor_source, closed_at
  FROM billing_month_closures
  WHERE ($1::text IS NULL OR organization_id = $1)
    AND ($2::date IS NULL OR billing_month = $2::date)
  ORDER BY organization_id, billing_month, operation
`;

export const BILLING_IDENTITIES_ADJUSTMENTS_SQL = `
  SELECT id, organization_id, to_char(billing_month, 'YYYY-MM') AS month,
         operation, requests, reason, corrects, actor, actor_source, created_at
  FROM billing_adjustments
  WHERE ($1::text IS NULL OR organization_id = $1)
    AND ($2::date IS NULL OR billing_month = $2::date)
  ORDER BY organization_id, billing_month, id
`;

/** The raw reader a Postgres-backed identity adapter is built from. */
export type BillingIdentityQueryClient = Pick<PrismaClient, 'raw' | 'query'>;

const CLOSURE_ROW_CODECS = {
  organization_id: 'pg/text@1',
  month: 'pg/text@1',
  operation: 'pg/text@1',
  billable_requests: 'pg/int4@1',
  adjustment_requests: 'pg/int4@1',
  total_requests: 'pg/int4@1',
  closed_by: 'pg/text@1',
  actor_source: 'pg/text@1',
  closed_at: 'pg/timestamptz-date@1',
} as const;

const ADJUSTMENT_ROW_CODECS = {
  id: 'pg/text@1',
  organization_id: 'pg/text@1',
  month: 'pg/text@1',
  operation: 'pg/text@1',
  requests: 'pg/int4@1',
  reason: 'pg/text@1',
  corrects: 'pg/jsonb@1',
  actor: 'pg/text@1',
  actor_source: 'pg/text@1',
  created_at: 'pg/timestamptz-date@1',
} as const;

function text(value: unknown, field: string): string {
  if (typeof value !== 'string') {
    throw internalError(`billing identity field ${field} is invalid`);
  }
  return value;
}

function integer(value: unknown, field: string): number {
  const parsed =
    typeof value === 'bigint'
      ? Number(value)
      : typeof value === 'number'
        ? value
        : Number.NaN;
  if (!Number.isSafeInteger(parsed)) {
    throw internalError(`billing identity field ${field} is invalid`);
  }
  return parsed;
}

function timestamp(value: unknown, field: string): string {
  const parsed = value instanceof Date ? value : undefined;
  if (parsed === undefined || Number.isNaN(parsed.getTime())) {
    throw internalError(`billing identity field ${field} is invalid`);
  }
  return parsed.toISOString();
}

/**
 * The SQL and mapping behind the typed port. It is constructed at a
 * composition root, never imported by another feature.
 */
export class PostgresBillingIdentityReader implements BillingIdentityReader {
  constructor(private readonly client: BillingIdentityQueryClient) {}

  async read(scope?: BillingIdentityScope): Promise<BillingIdentities> {
    const organizationId = scope?.organizationId ?? null;
    const month = scope === undefined ? null : `${scope.month}-01`;
    const closures = await queryRawRows(
      this.client,
      BILLING_IDENTITIES_CLOSURES_SQL,
      [organizationId, month],
      CLOSURE_ROW_CODECS,
    );
    const adjustments = await queryRawRows(
      this.client,
      BILLING_IDENTITIES_ADJUSTMENTS_SQL,
      [organizationId, month],
      ADJUSTMENT_ROW_CODECS,
    );
    return {
      closures: closures.map((row) => ({
        organizationId: text(row['organization_id'], 'organization_id'),
        month: text(row['month'], 'month'),
        operation: text(row['operation'], 'operation'),
        billableRequests: integer(
          row['billable_requests'],
          'billable_requests',
        ),
        adjustmentRequests: integer(
          row['adjustment_requests'],
          'adjustment_requests',
        ),
        totalRequests: integer(row['total_requests'], 'total_requests'),
        closedBy: text(row['closed_by'], 'closed_by'),
        actorSource: text(row['actor_source'], 'actor_source'),
        closedAt: timestamp(row['closed_at'], 'closed_at'),
      })),
      adjustments: adjustments.map((row) => ({
        id: text(row['id'], 'id'),
        organizationId: text(row['organization_id'], 'organization_id'),
        month: text(row['month'], 'month'),
        operation: text(row['operation'], 'operation'),
        requests: integer(row['requests'], 'requests'),
        reason: text(row['reason'], 'reason'),
        corrects: row['corrects'],
        actor: text(row['actor'], 'actor'),
        actorSource: text(row['actor_source'], 'actor_source'),
        createdAt: timestamp(row['created_at'], 'created_at'),
      })),
    };
  }
}
