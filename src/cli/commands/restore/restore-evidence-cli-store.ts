import { internalError } from '@/common/errors/app-error';
import { isRecord } from '@/common/is-record';
import { planRestoreApply } from './restore-apply-plan';
import { performRestoreApplyStep } from './restore-apply-step';
import type {
  RestoreBaseline,
  RestoreBaselineWindow,
} from './restore-baseline';
import {
  type RestoreCurrentState,
  checkRestoreEvidence,
} from './restore-evidence-report';
import type {
  RestoreCapturedEvidence,
  RestoreEvidenceReport,
  RestoreEvidenceStore,
} from './restore-evidence-store';
import { compareBillingAgainstBaseline } from './restore-guard';
import {
  type RestoreQueryClient,
  readBillingIdentities,
  readRestoreUsageEvidence,
} from './restore-postgres-evidence';
import {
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
  allowanceFor(organizationId: string): Promise<{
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

function monthStartOf(date: Date): string {
  return `${date.toISOString().slice(0, 7)}-01`;
}

export class RestoreEvidenceCliStore implements RestoreEvidenceStore {
  constructor(private readonly input: RestoreEvidenceCliStoreInput) {}

  get redisDatabase(): number | undefined {
    return this.input.redisDatabase;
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
    const quota = await readQuotaCounters(this.input.redis);
    const evidence = await readRestoreUsageEvidence(this.input.database, {
      from: new Date(window.from),
      to: new Date(window.to),
      monthStart: monthStartOf(new Date(window.from)),
    });
    return { quota, ...evidence };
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
      (value['status'] === 'reserved' ? sandboxReserved : sandboxReleased).add(
        value['request_id'],
      );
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
              state, expires_at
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
      { state: 'pending' | 'completed' | 'failed'; expiresAt: Date }
    >();
    for (const value of idempotencyRows) {
      if (
        !isRecord(value) ||
        typeof value['operation'] !== 'string' ||
        typeof value['organization_id'] !== 'string' ||
        typeof value['actor_scope'] !== 'string' ||
        typeof value['key_sha256'] !== 'string' ||
        !(value['expires_at'] instanceof Date) ||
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
        { state: value['state'], expiresAt: value['expires_at'] },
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
    return { lines: checkRestoreEvidence(baseline, state, now).lines };
  }

  async apply(
    baseline: RestoreBaseline,
    now: Date,
    actor: string,
  ): Promise<RestoreEvidenceReport> {
    const { tables, state } = await this.currentState(baseline);
    const identities = await readBillingIdentities(this.input.database);
    // Missing rows are reinserted; a closure whose total changed is a
    // conflict the plan keeps as a stop, never a row it reinserts over.
    const billingMissing = compareBillingAgainstBaseline(
      baseline,
      identities,
    ).missing;
    const steps = planRestoreApply(baseline, {
      quota: compareQuota(baseline, state.quota),
      sandbox: compareSandbox(baseline, state.sandbox),
      idempotency: compareIdempotency(baseline, tables.idempotency, now),
      billingMissing,
    });

    const lines: string[] = [];
    let stop = false;
    for (const step of steps) {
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
        lines.push(
          JSON.stringify({ event: 'restore_evidence_apply', ...outcome }),
        );
      } catch {
        stop = true;
        lines.push(
          JSON.stringify({
            event: 'restore_evidence_apply_failed',
            kind: step.kind,
            retryable: true,
          }),
        );
      }
    }
    lines.push(
      JSON.stringify({
        event: 'restore_evidence_apply_summary',
        restore_point: baseline.restorePoint,
        steps: steps.length,
        stopped: stop,
        actor,
        usage_policy:
          'no usage row is invented; the lost window stays unknown until reconciled',
      }),
    );
    return { lines };
  }
}
