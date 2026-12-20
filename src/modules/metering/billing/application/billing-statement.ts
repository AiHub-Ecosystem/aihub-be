import { canonicalJson } from '@/common/serialization/canonical-json';
import { parseQuotaMonth } from '@/modules/metering/public/quota-counter';

/** Operator-supported statement cardinality, measured by the billing benchmark. */
export const MAX_BILLING_STATEMENT_ORGANIZATIONS = 8_000;
export const MAX_BILLING_STATEMENT_OPERATIONS = 16;

export type BillingActorSource =
  | 'authenticated_user'
  | 'self_declared_operator'
  | 'legacy_unknown';

/**
 * What an Organization is billed for one UTC month (ADR-0097, #404).
 *
 * The billing month is the UTC calendar month of the moment a request
 * completes (`usage_records.created_at`). A statement bills successful,
 * non-replayed Production requests made with a customer key, plus the one
 * charge for a grading completed after its `504`, plus any adjustments. Every
 * request it leaves out is counted beside it with the reason.
 */

export type BillingStatementErrorCode =
  | 'BILLING_INVALID_MONTH'
  | 'BILLING_MONTH_NOT_ENDED'
  | 'BILLING_MONTH_CLOSED'
  | 'BILLING_INVALID_ADJUSTMENT'
  | 'BILLING_DATABASE_FAILURE'
  | 'BILLING_STATEMENT_TOO_LARGE';

/**
 * How far a multi-Organization close got before it failed (#1618). Closing is
 * one transaction per Organization, so the ones before the failure stay closed
 * and a re-run closes the rest. It holds ids only, no totals.
 */
export interface BillingCloseProgress {
  readonly closed: readonly string[];
  /** Absent when every close succeeded and only the final re-read failed. */
  readonly failed?: string;
}

export class BillingStatementError extends Error {
  constructor(
    readonly code: BillingStatementErrorCode,
    message: string,
    readonly progress?: BillingCloseProgress,
  ) {
    super(message);
    this.name = 'BillingStatementError';
  }
}

export interface BillingMonth {
  /** `YYYY-MM`. */
  readonly label: string;
  /** First instant of the month, UTC; also the stored `billing_month`. */
  readonly from: Date;
  /** First instant of the next month, UTC; exclusive. */
  readonly to: Date;
}

export function parseBillingMonth(raw: string): BillingMonth {
  const label = raw.trim();
  const month = parseQuotaMonth(label);
  if (month === undefined) {
    throw new BillingStatementError(
      'BILLING_INVALID_MONTH',
      'billing month must be YYYY-MM',
    );
  }
  return {
    label,
    from: month.start,
    to: month.end,
  };
}

/** Per Organization and operation, counted straight from the usage records. */
export interface BillingUsageRow {
  readonly organizationId: string;
  readonly operation: string;
  readonly billableResponses: number;
  readonly billableBackgroundCompletions: number;
  /**
   * Of the billable responses, how many were never fully sent (ADR-0258).
   * Audit only: it changes no amount and is not part of a closed month.
   */
  readonly billedUndeliveredRequests: number;
  /** Billed, but the quota counter could not confirm the increment. */
  readonly quotaUnverified: number;
  readonly excludedReplays: number;
  readonly excludedFailures: number;
  readonly excludedInternal: number;
  readonly excludedNonProduction: number;
}

export interface BillingAdjustmentRecord {
  readonly id: string;
  readonly organizationId: string;
  readonly operation: string;
  readonly requests: number;
  readonly reason: string;
  readonly corrects: BillingAdjustmentTarget;
  readonly actor: string;
  readonly actorSource: BillingActorSource;
  readonly createdAt: Date;
}

export type BillingAdjustmentTarget =
  | { readonly requestIds: readonly string[] }
  | { readonly period: { readonly from: string; readonly to: string } };

export interface BillingClosureRecord {
  readonly organizationId: string;
  readonly operation: string;
  readonly billableRequests: number;
  readonly adjustmentRequests: number;
  readonly totalRequests: number;
  readonly closedBy: string;
  readonly actorSource: BillingActorSource;
  readonly closedAt: Date;
}

/** The commercial terms a statement's cap reads, as they stand now. */
export interface BillingOrganizationTerms {
  readonly organizationId: string;
  /** `null` means unlimited, so nothing to cap. */
  readonly monthlyRequestQuota: number | null;
  readonly hardStopOnQuota: boolean;
}

export interface BillingStatementLine {
  readonly organizationId: string;
  readonly operation: string;
  /** Responses and background completions together, after the Hard stop cap. */
  readonly billableRequests: number;
  readonly backgroundCompletionRequests: number;
  readonly adjustmentRequests: number;
  readonly totalRequests: number;
  /** Billed, response undelivered (ADR-0258). Audit only, never billed again. */
  readonly billedUndeliveredRequests: number;
  readonly quotaUnverified: number;
  readonly excludedReplays: number;
  readonly excludedFailures: number;
  readonly excludedInternal: number;
  readonly excludedNonProduction: number;
}

/**
 * What a Hard stop Organization was served past its quota and is not billed
 * for (ADR-0260). Per Organization and month, because the quota is.
 */
export interface BillingOverQuota {
  readonly organizationId: string;
  readonly quota: number;
  /** Billable successes before the cap, including background and unverified. */
  readonly servedRequests: number;
  readonly notBilledRequests: number;
}

export interface BillingClosureDifference {
  readonly organizationId: string;
  readonly operation: string;
  readonly closedTotal: number;
  readonly currentTotal: number;
}

export interface BillingStatement {
  readonly month: BillingMonth;
  readonly lines: readonly BillingStatementLine[];
  readonly overQuota: readonly BillingOverQuota[];
  readonly adjustments: readonly BillingAdjustmentRecord[];
  /** Organizations whose month is closed, with when and by whom. */
  readonly closed: readonly {
    readonly organizationId: string;
    readonly closedBy: string;
    readonly actorSource: BillingActorSource;
    readonly closedAt: Date;
  }[];
  /** A closed month whose evidence no longer adds up to what was billed. */
  readonly differences: readonly BillingClosureDifference[];
}

export interface NewBillingAdjustment {
  readonly id: string;
  readonly organizationId: string;
  readonly month: BillingMonth;
  readonly operation: string;
  readonly requests: number;
  readonly reason: string;
  readonly corrects: BillingAdjustmentTarget;
  readonly actor: string;
}

export type BillingAdjustmentWriteResult =
  | { readonly status: 'created'; readonly adjustment: NewBillingAdjustment }
  | { readonly status: 'existing'; readonly adjustment: NewBillingAdjustment }
  | { readonly status: 'month_closed' };

/** Usage, adjustments, and closures as one database snapshot read them. */
export interface BillingSnapshot {
  readonly usage: readonly BillingUsageRow[];
  readonly adjustments: readonly BillingAdjustmentRecord[];
  readonly closures: readonly BillingClosureRecord[];
  readonly organizations: readonly BillingOrganizationTerms[];
}

export interface BillingStatementRepositoryPort {
  /** Reads all three from one snapshot, so a statement never mixes states. */
  snapshot(
    month: BillingMonth,
    organizationId: string | undefined,
  ): Promise<BillingSnapshot>;
  /**
   * Closes one Organization's month. The repository holds the month lock
   * (shared with `addAdjustment`) before it reads the snapshot, passes that
   * snapshot to `decide`, and stores the lines `decide` returns, still under
   * the lock. No lines, no write; it never rewrites a closure.
   */
  closeMonth(
    month: BillingMonth,
    organizationId: string,
    actor: string,
    decide: (snapshot: BillingSnapshot) => readonly BillingStatementLine[],
    /**
     * Runs inside the close's transaction, after its month lock and before
     * the totals are read, with the closure and adjustment identities read
     * there, so a restore-baseline guard sees the same state the close will
     * (#2440). A throw aborts the close.
     */
    guard?: (identities: ScopedBillingIdentities) => Promise<void>,
  ): Promise<void>;
  /** Refuses a month already closed for the Organization. */
  addAdjustment(
    input: NewBillingAdjustment,
    /**
     * Runs inside the adjustment's transaction, after its month lock and
     * before the write, with the closure/adjustment identities read there, so
     * a restore-baseline guard sees the same state the adjustment will
     * (#2440). A throw aborts the adjustment.
     */
    guard?: (identities: ScopedBillingIdentities) => Promise<void>,
  ): Promise<BillingAdjustmentWriteResult>;
  /**
   * Current closure and adjustment identities, for the restore baseline
   * guard (#2440): a supplied baseline refuses a write while one of its rows
   * is missing here. Optional so a test double without it still compiles;
   * the command fails closed when a baseline is supplied and it is absent.
   */
  readBillingIdentities?(): Promise<BillingIdentities>;
  close?(): Promise<void>;
}

export interface ScopedBillingIdentities extends BillingIdentities {
  /** The Organization and month the locked read covered. */
  readonly scope: { readonly organizationId: string; readonly month: string };
}

export interface BillingIdentities {
  readonly closures: readonly {
    readonly organizationId: string;
    readonly month: string;
    readonly operation: string;
    readonly billableRequests: number;
    readonly adjustmentRequests: number;
    readonly totalRequests: number;
    readonly closedBy: string;
    readonly actorSource: string;
    /** ISO-8601, so a restored closure with another timestamp conflicts. */
    readonly closedAt: string;
  }[];
  readonly adjustments: readonly {
    readonly id: string;
    readonly organizationId: string;
    readonly month: string;
    readonly operation: string;
    readonly requests: number;
    readonly reason: string;
    /** The stored `corrects` JSON, validated where a baseline is read. */
    readonly corrects: unknown;
    readonly actor: string;
    readonly actorSource: string;
    readonly createdAt: string;
  }[];
}

function key(organizationId: string, operation: string): string {
  return `${organizationId}\u0000${operation}`;
}

/** Code-unit order, so a statement's line and cap order never depends on locale. */
function compareStrings(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function byOperationKey(
  left: { readonly organizationId: string; readonly operation: string },
  right: { readonly organizationId: string; readonly operation: string },
): number {
  return compareStrings(
    key(left.organizationId, left.operation),
    key(right.organizationId, right.operation),
  );
}

export function buildBillingStatement(
  month: BillingMonth,
  usage: readonly BillingUsageRow[],
  adjustments: readonly BillingAdjustmentRecord[],
  closures: readonly BillingClosureRecord[],
  organizations: readonly BillingOrganizationTerms[],
): BillingStatement {
  const organizationIds = new Set(
    usage.map(({ organizationId }) => organizationId),
  );
  const operationIds = new Set(usage.map(({ operation }) => operation));
  for (const row of [...adjustments, ...closures]) {
    organizationIds.add(row.organizationId);
    operationIds.add(row.operation);
  }
  if (
    organizationIds.size > MAX_BILLING_STATEMENT_ORGANIZATIONS ||
    operationIds.size > MAX_BILLING_STATEMENT_OPERATIONS
  ) {
    throw new BillingStatementError(
      'BILLING_STATEMENT_TOO_LARGE',
      'billing statement exceeds its supported cardinality',
    );
  }
  const lines = new Map<string, BillingStatementLine>();
  const empty = (organizationId: string, operation: string) => ({
    organizationId,
    operation,
    billableRequests: 0,
    backgroundCompletionRequests: 0,
    adjustmentRequests: 0,
    totalRequests: 0,
    billedUndeliveredRequests: 0,
    quotaUnverified: 0,
    excludedReplays: 0,
    excludedFailures: 0,
    excludedInternal: 0,
    excludedNonProduction: 0,
  });

  const served = new Map<string, number>();
  for (const row of usage) {
    const billable = row.billableResponses + row.billableBackgroundCompletions;
    served.set(
      row.organizationId,
      (served.get(row.organizationId) ?? 0) + billable,
    );
    lines.set(key(row.organizationId, row.operation), {
      ...empty(row.organizationId, row.operation),
      billableRequests: billable,
      backgroundCompletionRequests: row.billableBackgroundCompletions,
      totalRequests: billable,
      billedUndeliveredRequests: row.billedUndeliveredRequests,
      quotaUnverified: row.quotaUnverified,
      excludedReplays: row.excludedReplays,
      excludedFailures: row.excludedFailures,
      excludedInternal: row.excludedInternal,
      excludedNonProduction: row.excludedNonProduction,
    });
  }

  // Hard stop caps the bill, not the gate (ADR-0260): one quota per
  // Organization and month, spent in operation order so a statement is
  // reproducible. The quota in force now is the one applied; #1125 decides
  // what a mid-month change means.
  const quotas = new Map<string, number>();
  for (const org of organizations) {
    if (org.hardStopOnQuota && org.monthlyRequestQuota !== null) {
      quotas.set(org.organizationId, org.monthlyRequestQuota);
    }
  }
  const billed = new Map<string, number>();
  for (const line of [...lines.values()].sort(byOperationKey)) {
    const quota = quotas.get(line.organizationId);
    if (quota === undefined) {
      continue;
    }
    const already = billed.get(line.organizationId) ?? 0;
    const cap = Math.max(0, quota - already);
    const requests = Math.min(line.billableRequests, cap);
    billed.set(line.organizationId, already + requests);
    lines.set(key(line.organizationId, line.operation), {
      ...line,
      billableRequests: requests,
      totalRequests: requests,
    });
  }

  const overQuota: BillingOverQuota[] = [];
  for (const [organizationId, quota] of [...quotas.entries()].sort(([a], [b]) =>
    compareStrings(a, b),
  )) {
    const servedRequests = served.get(organizationId) ?? 0;
    if (servedRequests > quota) {
      overQuota.push({
        organizationId,
        quota,
        servedRequests,
        notBilledRequests: servedRequests - quota,
      });
    }
  }
  for (const adjustment of adjustments) {
    const k = key(adjustment.organizationId, adjustment.operation);
    const line =
      lines.get(k) ?? empty(adjustment.organizationId, adjustment.operation);
    lines.set(k, {
      ...line,
      adjustmentRequests: line.adjustmentRequests + adjustment.requests,
      totalRequests: line.totalRequests + adjustment.requests,
    });
  }

  const sorted = [...lines.values()].sort(byOperationKey);

  const closedBy = new Map<
    string,
    { closedBy: string; actorSource: BillingActorSource; closedAt: Date }
  >();
  const closedTotals = new Map<string, number>();
  const linesByOrganization = new Map<string, Set<string>>();
  const closuresByOrganization = new Map<string, Set<string>>();
  for (const line of sorted) {
    const keys = linesByOrganization.get(line.organizationId) ?? new Set();
    keys.add(key(line.organizationId, line.operation));
    linesByOrganization.set(line.organizationId, keys);
  }
  for (const closure of closures) {
    closedBy.set(closure.organizationId, {
      closedBy: closure.closedBy,
      actorSource: closure.actorSource,
      closedAt: closure.closedAt,
    });
    const k = key(closure.organizationId, closure.operation);
    closedTotals.set(k, closure.totalRequests);
    const keys =
      closuresByOrganization.get(closure.organizationId) ?? new Set();
    keys.add(k);
    closuresByOrganization.set(closure.organizationId, keys);
  }

  const differences: BillingClosureDifference[] = [];
  for (const organizationId of closedBy.keys()) {
    const keys = new Set([
      ...(linesByOrganization.get(organizationId) ?? []),
      ...(closuresByOrganization.get(organizationId) ?? []),
    ]);
    for (const k of [...keys].sort()) {
      const current = lines.get(k)?.totalRequests ?? 0;
      const stored = closedTotals.get(k) ?? 0;
      if (current !== stored) {
        const [, operation = ''] = k.split('\u0000');
        differences.push({
          organizationId,
          operation,
          closedTotal: stored,
          currentTotal: current,
        });
      }
    }
  }

  return {
    month,
    lines: sorted,
    overQuota,
    adjustments,
    closed: [...closedBy.entries()]
      .sort(([a], [b]) => compareStrings(a, b))
      .map(([organizationId, value]) => ({ organizationId, ...value })),
    differences,
  };
}

export interface BillingStatementRequest {
  readonly month: BillingMonth;
  readonly organizationId?: string;
  /** Present to close the month as this actor. */
  readonly closeAs?: string;
  /** Runs under each close's month lock before it reads totals (#2440). */
  readonly guard?: (identities: ScopedBillingIdentities) => Promise<void>;
  readonly now: Date;
}

export class BillingStatementService {
  constructor(private readonly repository: BillingStatementRepositoryPort) {}

  async statement(request: BillingStatementRequest): Promise<BillingStatement> {
    const { month, organizationId } = request;
    if (request.closeAs !== undefined && request.now < month.to) {
      throw new BillingStatementError(
        'BILLING_MONTH_NOT_ENDED',
        'a month can only be closed after it ends',
      );
    }

    const statement = await this.read(month, organizationId);
    if (request.closeAs === undefined) {
      return statement;
    }

    // Already-closed Organizations are compared above, never rewritten. Each
    // open one closes on its own under its month lock, which rereads its
    // totals, so a run interrupted halfway resumes on the next one.
    const closed = new Set(statement.closed.map((c) => c.organizationId));
    const open = new Set(
      statement.lines
        .filter((line) => !closed.has(line.organizationId))
        .map((line) => line.organizationId),
    );
    const done: string[] = [];
    for (const id of open) {
      try {
        await this.repository.closeMonth(
          month,
          id,
          request.closeAs,
          (locked) => {
            const current = buildBillingStatement(
              month,
              locked.usage,
              locked.adjustments,
              locked.closures,
              locked.organizations,
            );
            return current.closed.length > 0 ? [] : current.lines;
          },
          request.guard,
        );
      } catch (error) {
        // The cause stays out of the message: it can carry database text.
        throw new BillingStatementError(
          error instanceof BillingStatementError
            ? error.code
            : 'BILLING_DATABASE_FAILURE',
          'month close stopped partway; re-run to close the rest',
          { closed: [...done], failed: id },
        );
      }
      done.push(id);
    }
    if (open.size === 0) {
      return statement;
    }
    try {
      return await this.read(month, organizationId);
    } catch (error) {
      // Every close committed; only the report failed. Say so.
      throw new BillingStatementError(
        error instanceof BillingStatementError
          ? error.code
          : 'BILLING_DATABASE_FAILURE',
        'month closed but the statement could not be read; re-run to read it',
        { closed: [...done] },
      );
    }
  }

  private async read(
    month: BillingMonth,
    organizationId: string | undefined,
  ): Promise<BillingStatement> {
    const { usage, adjustments, closures, organizations } =
      await this.repository.snapshot(month, organizationId);
    return buildBillingStatement(
      month,
      usage,
      adjustments,
      closures,
      organizations,
    );
  }

  async adjust(
    input: NewBillingAdjustment,
    guard?: (identities: ScopedBillingIdentities) => Promise<void>,
  ): Promise<'created' | 'reused'> {
    if (
      !/^badj_[0-9A-HJKMNP-TV-Z]{26}$/.test(input.id) ||
      !Number.isInteger(input.requests) ||
      input.requests === 0 ||
      input.reason.trim().length === 0 ||
      input.reason.length > 500 ||
      input.actor.trim().length === 0 ||
      !validTarget(input.corrects)
    ) {
      throw new BillingStatementError(
        'BILLING_INVALID_ADJUSTMENT',
        'billing adjustment is invalid',
      );
    }
    const result = await this.repository.addAdjustment(input, guard);
    if (result.status === 'month_closed') {
      throw new BillingStatementError(
        'BILLING_MONTH_CLOSED',
        'the month is closed; record the correction in an open month',
      );
    }
    if (
      result.status === 'existing' &&
      !sameBillingAdjustment(input, result.adjustment)
    ) {
      throw new BillingStatementError(
        'BILLING_INVALID_ADJUSTMENT',
        'adjustment id was reused with different values',
      );
    }
    return result.status === 'created' ? 'created' : 'reused';
  }
}

function sameBillingAdjustment(
  requested: NewBillingAdjustment,
  stored: NewBillingAdjustment,
): boolean {
  return (
    requested.id === stored.id &&
    requested.organizationId === stored.organizationId &&
    requested.month.label === stored.month.label &&
    requested.operation === stored.operation &&
    requested.requests === stored.requests &&
    requested.reason === stored.reason &&
    canonicalJson(requested.corrects) === canonicalJson(stored.corrects) &&
    requested.actor === stored.actor
  );
}

function validTarget(target: BillingAdjustmentTarget): boolean {
  if ('requestIds' in target) {
    return (
      target.requestIds.length > 0 &&
      target.requestIds.every((id) => id.trim().length > 0)
    );
  }
  const from = Date.parse(target.period.from);
  const to = Date.parse(target.period.to);
  return Number.isFinite(from) && Number.isFinite(to) && from < to;
}
