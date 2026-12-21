import { internalError } from '@/common/errors/app-error';
import { isRecord } from '@/common/is-record';
import type { BillingIdentityReader } from '@/modules/metering/public/billing-statement';
import { planRestoreApply, restoreStepLabel } from './restore-apply-plan';
import {
  RestoreConflictError,
  performRestoreApplyStep,
} from './restore-apply-step';
import type {
  RestoreBaseline,
  RestoreBaselineWindow,
} from './restore-baseline';
import {
  type RestoreCurrentState,
  checkRestoreEvidence,
  restoreCheckSummary,
} from './restore-evidence-report';
import type {
  RestoreApplyOptions,
  RestoreCapturedEvidence,
  RestoreEvidenceReport,
  RestoreEvidenceStore,
} from './restore-evidence-store';
import {
  billingUnknownLines,
  boundedUnknownLines,
  settledBaseline,
  unavailableLines,
} from './restore-evidence-unknowns';
import { compareBillingAgainstBaseline } from './restore-guard';
import {
  type RestoreQueryClient,
  monthStartOf,
  readDatabaseHost,
  readRestoreUsageEvidence,
} from './restore-postgres-evidence';
import {
  type RestoreSandboxComparison,
  compareIdempotency,
  compareQuota,
  compareSandbox,
  idempotencyIdentity,
} from './restore-recovery';
import {
  type RestoreRedisClient,
  readCounterOrNull,
  readQuotaCounters,
} from './restore-redis-evidence';

/** The Sandbox allowance seams admission already owns. */
export interface RestoreSandboxBudget {
  /** The allowance for the baseline month at `monthStart`, or null if unreadable. */
  allowanceFor(
    organizationId: string,
    monthStart: Date,
  ): Promise<{
    readonly monthlyLimit: number;
    readonly reserved: number;
    readonly sharedMonthlyLimit: number;
    readonly sharedReserved: number;
  } | null>;
}

export interface RestoreEvidenceCliStoreInput {
  readonly database: RestoreQueryClient & {
    $transaction<T>(
      work: (transaction: RestoreQueryClient) => Promise<T>,
    ): Promise<T>;
  };
  readonly redis: RestoreRedisClient;
  readonly redisDatabase: number | undefined;
  readonly sandbox: RestoreSandboxBudget;
  /** The billing identity port, composed at the CLI root (#2440). */
  readonly billingIdentities: BillingIdentityReader;
  /** True when the baseline reads a scratch restore of a dump. */
  readonly dumpSourced?: boolean;
}

interface EvidenceTables {
  readonly sandboxReserved: ReadonlySet<string>;
  readonly sandboxReleased: ReadonlySet<string>;
  readonly allowanceDefaults: ReadonlyMap<string, number>;
  readonly allowanceOverrides: ReadonlyMap<string, number>;
  readonly idempotency: ReadonlyMap<
    string,
    {
      readonly state: 'pending' | 'completed' | 'failed';
      readonly expiresAt: Date;
    }
  >;
  readonly requests: ReadonlySet<string>;
  readonly dispatchAttempts: ReadonlySet<string>;
}

export class RestoreEvidenceCliStore implements RestoreEvidenceStore {
  constructor(private readonly input: RestoreEvidenceCliStoreInput) {}

  get redisDatabase(): number | undefined {
    return this.input.redisDatabase;
  }

  async databaseHost(): Promise<string> {
    return readDatabaseHost(this.input.database);
  }

  async databaseName(): Promise<string> {
    const rows = await this.input.database.$queryRawUnsafe<readonly unknown[]>(
      'SELECT current_database() AS database',
    );
    const row = rows[0];
    if (!isRecord(row) || typeof row['database'] !== 'string') {
      throw internalError('restore evidence database name is invalid');
    }
    return row['database'];
  }

  async readEvidence(
    window: RestoreBaselineWindow,
  ): Promise<RestoreCapturedEvidence> {
    // Dump-sourced evidence never mixes scratch Postgres with live Redis: the
    // dump holds no Redis state, so the counters are an explicit unknown
    // (reported by check as unavailable, never as an empty section).
    const quota =
      this.input.dumpSourced === true
        ? []
        : await readQuotaCounters(this.input.redis);
    const evidence = await readRestoreUsageEvidence(this.input.database, {
      from: new Date(window.from),
      to: new Date(window.to),
      monthStart: monthStartOf(new Date(window.from)),
      allowanceFor: async (organizationId, at) =>
        this.input.sandbox.allowanceFor(organizationId, at),
    });
    return {
      quota,
      ...evidence,
      ...(this.input.dumpSourced === true
        ? {
            unavailable: [
              'quota: dump source has no Redis state; restore Redis counters from live state or waive',
            ],
          }
        : {}),
    };
  }

  /**
   * The consumed Sandbox allowance now, per Organization the baseline saw,
   * read through the admission seam the dispatcher uses. A month whose rows
   * were rolled back reads lower, which is exactly the replenishment the
   * baseline must expose before admission resumes.
   */
  private async allowanceConflicts(
    baseline: RestoreBaseline,
  ): Promise<RestoreSandboxComparison[]> {
    const conflicts: RestoreSandboxComparison[] = [];
    const monthStart = new Date(
      `${baseline.window.from.slice(0, 7)}-01T00:00:00.000Z`,
    );
    for (const row of baseline.sandbox.allowance.effective) {
      const now = await this.input.sandbox.allowanceFor(
        row.organizationId,
        monthStart,
      );
      if (now === null) {
        conflicts.push({
          kind: 'allowance_unreadable',
          organizationId: row.organizationId,
          monthStart: row.monthStart,
        });
        continue;
      }
      if (
        now.reserved < row.reserved ||
        now.sharedReserved < row.sharedReserved
      ) {
        conflicts.push({
          kind: 'allowance_lowered',
          organizationId: row.organizationId,
          monthStart: row.monthStart,
          baseline: row.reserved,
          current: now.reserved,
        });
      }
      if (now.sharedReserved > now.sharedMonthlyLimit) {
        conflicts.push({
          kind: 'shared_limit_exceeded',
          organizationId: row.organizationId,
          monthStart: row.monthStart,
          baseline: now.sharedMonthlyLimit,
          current: now.sharedReserved,
        });
      }
      if (now.reserved > now.monthlyLimit) {
        conflicts.push({
          kind: 'organization_limit_exceeded',
          organizationId: row.organizationId,
          monthStart: row.monthStart,
          baseline: now.monthlyLimit,
          current: now.reserved,
        });
      }
      // A changed policy is a reconciliation item: admission must not resume
      // on a limit the baseline never recorded.
      if (now.monthlyLimit !== row.monthlyLimit) {
        conflicts.push({
          kind: 'allowance_limit_changed',
          organizationId: row.organizationId,
          monthStart: row.monthStart,
          baseline: row.monthlyLimit,
          current: now.monthlyLimit,
        });
      }
      if (now.sharedMonthlyLimit !== row.sharedMonthlyLimit) {
        conflicts.push({
          kind: 'shared_limit_changed',
          organizationId: row.organizationId,
          monthStart: row.monthStart,
          baseline: row.sharedMonthlyLimit,
          current: now.sharedMonthlyLimit,
        });
      }
    }
    // Organizations the capture could not read are still unknown, and one
    // that reads now is not a reason to clear them.
    for (const organizationId of baseline.sandbox.allowance.unreadable ?? []) {
      conflicts.push({
        kind: 'allowance_unreadable',
        organizationId,
        monthStart: `${baseline.window.from.slice(0, 7)}-01`,
      });
    }
    return conflicts;
  }

  private async readTables(baseline: RestoreBaseline): Promise<EvidenceTables> {
    const client = this.input.database;
    const windowFrom = new Date(baseline.window.from);
    const windowTo = new Date(baseline.window.to);
    const monthStart = monthStartOf(windowFrom);

    const sandboxRows = await client.$queryRawUnsafe<readonly unknown[]>(
      `SELECT request_id, status FROM sandbox_dispatch_reservations
       WHERE month_start >= $1::date`,
      monthStart,
    );
    const sandboxReserved = new Set<string>();
    const sandboxReleased = new Set<string>();
    for (const value of sandboxRows) {
      if (!isRecord(value) || typeof value['request_id'] !== 'string') {
        throw internalError('restore evidence sandbox row is invalid');
      }
      // A corrupted status is refused: reading it as released would suppress
      // the missing-reservation unknown for a unit that may still be held.
      if (value['status'] === 'reserved') {
        sandboxReserved.add(value['request_id']);
      } else if (value['status'] === 'released') {
        sandboxReleased.add(value['request_id']);
      } else {
        throw internalError('restore evidence sandbox status is invalid');
      }
    }
    const defaults = await client.$queryRawUnsafe<readonly unknown[]>(
      'SELECT month_start::text AS month_start, allowance FROM sandbox_allowance_defaults',
    );
    const overrides = await client.$queryRawUnsafe<readonly unknown[]>(
      'SELECT organization_id, month_start::text AS month_start, allowance FROM sandbox_allowance_overrides',
    );
    const idempotencyRows = await client.$queryRawUnsafe<readonly unknown[]>(
      `SELECT operation, COALESCE(organization_id, '') AS organization_id,
              actor_scope,
              encode(sha256(idempotency_key::bytea), 'hex') AS key_sha256,
              state, expires_at, response_status
       FROM idempotency_records
       WHERE created_at >= $1 OR expires_at >= $1`,
      windowFrom,
    );
    const requestRows = await client.$queryRawUnsafe<readonly unknown[]>(
      `SELECT request_id FROM usage_records
       WHERE created_at >= $1 AND created_at <= $2`,
      windowFrom,
      windowTo,
    );
    const dispatchRows = await client.$queryRawUnsafe<readonly unknown[]>(
      `SELECT attempt_id::text AS attempt_id FROM dispatch_attempts
       WHERE created_at >= $1 AND created_at <= $2`,
      windowFrom,
      windowTo,
    );

    const idempotency = new Map<
      string,
      {
        state: 'pending' | 'completed' | 'failed';
        expiresAt: Date;
        responseStatus: number | null;
      }
    >();
    for (const value of idempotencyRows) {
      if (
        !isRecord(value) ||
        typeof value['operation'] !== 'string' ||
        typeof value['organization_id'] !== 'string' ||
        typeof value['actor_scope'] !== 'string' ||
        typeof value['key_sha256'] !== 'string' ||
        !(value['expires_at'] instanceof Date) ||
        (value['response_status'] !== null &&
          typeof value['response_status'] !== 'number') ||
        (value['state'] !== 'pending' &&
          value['state'] !== 'completed' &&
          value['state'] !== 'failed')
      ) {
        throw internalError('restore evidence idempotency row is invalid');
      }
      idempotency.set(
        idempotencyIdentity({
          operation: value['operation'],
          organizationId: value['organization_id'],
          actorScope: value['actor_scope'],
          keySha256: value['key_sha256'],
        }),
        {
          state: value['state'],
          expiresAt: value['expires_at'],
          responseStatus: value['response_status'],
        },
      );
    }
    const ids = (rows: readonly unknown[], field: string): Set<string> => {
      const out = new Set<string>();
      for (const value of rows) {
        if (!isRecord(value) || typeof value[field] !== 'string') {
          throw internalError('restore evidence inventory row is invalid');
        }
        out.add(value[field]);
      }
      return out;
    };
    return {
      sandboxReserved,
      sandboxReleased,
      allowanceDefaults: new Map(
        defaults.map((value) => {
          if (
            !isRecord(value) ||
            typeof value['month_start'] !== 'string' ||
            typeof value['allowance'] !== 'number'
          ) {
            throw internalError('restore evidence allowance row is invalid');
          }
          return [value['month_start'], value['allowance']] as const;
        }),
      ),
      allowanceOverrides: new Map(
        overrides.map((value) => {
          if (
            !isRecord(value) ||
            typeof value['organization_id'] !== 'string' ||
            typeof value['month_start'] !== 'string' ||
            typeof value['allowance'] !== 'number'
          ) {
            throw internalError('restore evidence allowance row is invalid');
          }
          return [
            `${value['organization_id']}:${value['month_start']}`,
            value['allowance'],
          ] as const;
        }),
      ),
      idempotency,
      requests: ids(requestRows, 'request_id'),
      dispatchAttempts: ids(dispatchRows, 'attempt_id'),
    };
  }

  private async currentState(baseline: RestoreBaseline): Promise<{
    readonly tables: EvidenceTables;
    readonly state: RestoreCurrentState;
  }> {
    const tables = await this.readTables(baseline);
    const quota = new Map<string, number | null>();
    for (const row of baseline.quota) {
      quota.set(
        `${row.organizationId}:${row.month}`,
        await readCounterOrNull(
          this.input.redis,
          row.organizationId,
          row.month,
        ),
      );
    }
    const currentUsage = (
      await readRestoreUsageEvidence(this.input.database, {
        from: new Date(baseline.window.from),
        to: new Date(baseline.window.to),
        monthStart: monthStartOf(new Date(baseline.window.from)),
      })
    ).usage;
    return {
      tables,
      state: {
        quota,
        sandbox: {
          reserved: tables.sandboxReserved,
          released: tables.sandboxReleased,
          defaults: tables.allowanceDefaults,
          overrides: tables.allowanceOverrides,
          allowance: await this.allowanceConflicts(baseline),
        },
        idempotency: tables.idempotency,
        usage: currentUsage,
        requests: tables.requests,
        dispatchAttempts: tables.dispatchAttempts,
      },
    };
  }

  async check(
    baseline: RestoreBaseline,
    now: Date,
  ): Promise<RestoreEvidenceReport> {
    const { state } = await this.currentState(baseline);
    // One summary after every unknown class, so it never says reconciled
    // while the gate still has a line to act on.
    const lines = [
      ...checkRestoreEvidence(baseline, state, now).lines,
      ...boundedUnknownLines(baseline),
      ...unavailableLines(baseline),
      ...billingUnknownLines(
        baseline,
        await this.input.billingIdentities.read(),
      ),
    ];
    return { lines: [...lines, restoreCheckSummary(baseline, lines)] };
  }

  async apply(
    baseline: RestoreBaseline,
    now: Date,
    actor: string,
    options: RestoreApplyOptions,
  ): Promise<RestoreEvidenceReport> {
    const { tables, state } = await this.currentState(baseline);
    const identities = await this.input.billingIdentities.read();
    // Missing rows are reinserted; a closure whose total changed is a
    // conflict the plan keeps as a stop, never a row it reinserts over.
    const steps = planRestoreApply(baseline, {
      quota: compareQuota(baseline, state.quota),
      sandbox: compareSandbox(baseline, state.sandbox),
      idempotency: compareIdempotency(baseline, tables.idempotency, now),
      billingMissing: compareBillingAgainstBaseline(baseline, identities)
        .missing,
    });
    const appliedSteps = new Set(baseline.operational?.appliedSteps ?? []);

    const lines: string[] = [];
    const settled: string[] = [];
    let stop: 'conflict' | 'failed' | undefined;
    for (const step of steps) {
      const label = restoreStepLabel(step);
      if (appliedSteps.has(label)) {
        // A completed idempotent effect from an earlier run is skipped, so a
        // retry resumes instead of repeating it.
        lines.push(
          JSON.stringify({
            event: 'restore_evidence_apply_already_done',
            kind: step.kind,
          }),
        );
        continue;
      }
      if (stop) {
        lines.push(
          JSON.stringify({
            event: 'restore_evidence_apply_skipped',
            kind: step.kind,
            reason: 'an earlier kind failed; retry after fixing it',
          }),
        );
        continue;
      }
      try {
        const outcome = await performRestoreApplyStep(step, this.input);
        appliedSteps.add(label);
        settled.push(label);
        lines.push(
          JSON.stringify({ event: 'restore_evidence_apply', ...outcome }),
        );
      } catch (error) {
        // A conflict is a stop, never a completed step: the row stays missing
        // from the baseline and the next retry plans it again.
        stop = error instanceof RestoreConflictError ? 'conflict' : 'failed';
        lines.push(
          JSON.stringify({
            event:
              stop === 'conflict'
                ? 'restore_evidence_apply_conflict'
                : 'restore_evidence_apply_failed',
            kind: step.kind,
            step: label,
            // A stopped step is unresolved, never a completed effect.
            status: 'unknown',
            retryable: true,
          }),
        );
      }
    }
    const summary = JSON.stringify({
      event: 'restore_evidence_apply_summary',
      restore_point: baseline.restorePoint,
      steps: appliedSteps.size,
      stopped: stop !== undefined,
      actor,
      waivers: options.waivers.length,
      usage_policy:
        'no usage row is invented; the lost window stays unknown until reconciled',
    });
    // The state after apply, from the same comparison a check runs, so an
    // apply cannot report the gate cleared while unknown evidence remains.
    const after = await this.currentState(baseline);
    // A step settled by this run or an earlier one is not a remaining gap, so
    // the post-apply comparison reads the baseline as settled effects left it.
    const post = checkRestoreEvidence(
      settledBaseline(baseline, appliedSteps),
      after.state,
      now,
    );
    const finalLines = [
      ...post.lines,
      ...boundedUnknownLines(baseline),
      ...unavailableLines(baseline),
      ...billingUnknownLines(
        baseline,
        await this.input.billingIdentities.read(),
      ),
    ];
    lines.push(
      ...finalLines,
      restoreCheckSummary(baseline, finalLines),
      summary,
    );
    return {
      lines,
      appliedSteps: settled,
      ...(stop === undefined ? {} : { stopped: stop }),
    };
  }
}
