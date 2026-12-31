import { internalError } from '@/common/errors/app-error';
import { isRecord } from '@/common/is-record';
import type { BillingIdentityReader } from '@/modules/metering/public/billing-statement';
import {
  type PrismaClient,
  type RawRowCodecs,
  queryRawRows,
} from '@/modules/persistence/persistence.module';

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
import { nullableRawValue, rawValue } from './restore-postgres-codecs';
import {
  monthStartOf,
  readRestoreUsageEvidence,
} from './restore-postgres-evidence';
import {
  type RestoreSandboxReservationIdentity,
  compareAllowance,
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
  readonly database: PrismaClient;
  readonly redis: RestoreRedisClient;
  readonly redisDatabase: number | undefined;
  readonly sandbox: RestoreSandboxBudget;
  /** The billing identity port, composed at the CLI root (#2440). */
  readonly billingIdentities: BillingIdentityReader;
  /** True when the baseline reads a scratch restore of a dump. */
  readonly dumpSourced?: boolean;
}

const DATABASE_NAME_CODECS: RawRowCodecs = {
  database: rawValue('text'),
};
const SANDBOX_RESERVATION_CODECS: RawRowCodecs = {
  request_id: rawValue('text'),
  organization_id: rawValue('text'),
  month_start: rawValue('text'),
  api_key_id: nullableRawValue('text'),
  pool: rawValue('text'),
  status: rawValue('text'),
};
const ALLOWANCE_DEFAULT_CODECS: RawRowCodecs = {
  month_start: rawValue('text'),
  allowance: rawValue('integer'),
};
const ALLOWANCE_OVERRIDE_CODECS: RawRowCodecs = {
  organization_id: rawValue('text'),
  month_start: rawValue('text'),
  allowance: rawValue('integer'),
};
const IDEMPOTENCY_CODECS: RawRowCodecs = {
  operation: rawValue('text'),
  organization_id: rawValue('text'),
  actor_scope: rawValue('text'),
  key_sha256: rawValue('text'),
  state: rawValue('text'),
  expires_at: rawValue('timestamp with time zone'),
  response_status: nullableRawValue('integer'),
};
const REQUEST_ID_CODECS: RawRowCodecs = { request_id: rawValue('text') };
const ATTEMPT_ID_CODECS: RawRowCodecs = { attempt_id: rawValue('uuid') };

interface EvidenceTables {
  readonly sandboxReservations: ReadonlyMap<
    string,
    RestoreSandboxReservationIdentity
  >;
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

  async databaseName(): Promise<string> {
    const rows = await queryRawRows(
      this.input.database,
      'SELECT current_database() AS database',
      [],
      DATABASE_NAME_CODECS,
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

  private async readTables(baseline: RestoreBaseline): Promise<EvidenceTables> {
    const client = this.input.database;
    const windowFrom = new Date(baseline.window.from);
    const windowTo = new Date(baseline.window.to);
    const monthStart = monthStartOf(windowFrom);

    const sandboxRows = await queryRawRows(
      client,
      `SELECT request_id, organization_id, month_start::text AS month_start,
              api_key_id, pool, status
       FROM sandbox_dispatch_reservations
       WHERE month_start >= $1::date`,
      [monthStart],
      SANDBOX_RESERVATION_CODECS,
    );
    const sandboxReservations = new Map<
      string,
      RestoreSandboxReservationIdentity
    >();
    for (const value of sandboxRows) {
      const apiKeyId = isRecord(value) ? value['api_key_id'] : undefined;
      if (
        !isRecord(value) ||
        typeof value['request_id'] !== 'string' ||
        typeof value['organization_id'] !== 'string' ||
        typeof value['month_start'] !== 'string' ||
        typeof value['pool'] !== 'string' ||
        (apiKeyId !== null && typeof apiKeyId !== 'string')
      ) {
        throw internalError('restore evidence sandbox row is invalid');
      }
      // A corrupted status is refused: reading it as released would suppress
      // the missing-reservation unknown for a unit that may still be held.
      if (value['status'] !== 'reserved' && value['status'] !== 'released') {
        throw internalError('restore evidence sandbox status is invalid');
      }
      sandboxReservations.set(value['request_id'], {
        organizationId: value['organization_id'],
        apiKeyId,
        monthStart: value['month_start'],
        pool: value['pool'],
        status: value['status'],
      });
    }
    const defaults = await queryRawRows(
      client,
      'SELECT month_start::text AS month_start, allowance FROM sandbox_allowance_defaults',
      [],
      ALLOWANCE_DEFAULT_CODECS,
    );
    const overrides = await queryRawRows(
      client,
      'SELECT organization_id, month_start::text AS month_start, allowance FROM sandbox_allowance_overrides',
      [],
      ALLOWANCE_OVERRIDE_CODECS,
    );
    const idempotencyRows = await queryRawRows(
      client,
      `SELECT operation, COALESCE(organization_id, '') AS organization_id,
              actor_scope,
              encode(sha256(convert_to(idempotency_key, 'UTF8')), 'hex') AS key_sha256,
              state, expires_at, response_status
       FROM idempotency_records
       WHERE created_at >= $1 OR expires_at >= $1`,
      [windowFrom],
      IDEMPOTENCY_CODECS,
    );
    const requestRows = await queryRawRows(
      client,
      `SELECT request_id FROM usage_records
       WHERE created_at >= $1 AND created_at <= $2`,
      [windowFrom, windowTo],
      REQUEST_ID_CODECS,
    );
    const dispatchRows = await queryRawRows(
      client,
      `SELECT attempt_id::text AS attempt_id FROM dispatch_attempts
       WHERE created_at >= $1 AND created_at <= $2`,
      [windowFrom, windowTo],
      ATTEMPT_ID_CODECS,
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
      sandboxReservations,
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
          reservations: tables.sandboxReservations,
          defaults: tables.allowanceDefaults,
          overrides: tables.allowanceOverrides,
          allowance: await compareAllowance(
            baseline,
            new Date(`${baseline.window.from.slice(0, 7)}-01T00:00:00.000Z`),
            async (organizationId, monthStart) =>
              this.input.sandbox.allowanceFor(organizationId, monthStart),
          ),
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
    const remaining = settledBaseline(
      baseline,
      new Set(baseline.operational?.appliedSteps ?? []),
      state.idempotency,
    );
    // One summary after every unknown class, so it never says reconciled
    // while the gate still has a line to act on.
    const lines = [
      ...checkRestoreEvidence(remaining, state, now).lines,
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
    // The plan already reflects current database and Redis state. A recorded
    // label cannot prove that an effect survived a later restore.
    for (const step of steps) {
      const label = restoreStepLabel(step);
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
        if (!appliedSteps.has(label)) settled.push(label);
        appliedSteps.add(label);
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
    // Only a still-present failed tombstone leaves the baseline comparison;
    // every other effect is rechecked against the state read after apply.
    const post = checkRestoreEvidence(
      settledBaseline(baseline, appliedSteps, after.state.idempotency),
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
