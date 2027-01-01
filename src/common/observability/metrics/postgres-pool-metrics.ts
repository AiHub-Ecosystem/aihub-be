import { performance } from 'node:perf_hooks';

import { Counter, Gauge } from '@prometheus-io/client';

import { recordMetricsCollectorRun } from './collector-metrics';
import { registry } from './registry';

const postgresPoolErrorsTotal = new Counter({
  name: 'aihub_postgres_pool_errors_total',
  help: 'PostgreSQL pool and checked-out client errors by pool and SQLSTATE class.',
  labelNames: ['pool', 'sqlstate_class'],
  registers: [registry],
});

/**
 * What a pool is labelled as in `aihub_postgres_pool_errors_total`.
 *
 * A pool belongs to a connection role rather than to the module that happens to
 * open it, because ADR-0088 collapses the per-module pools into one pool per
 * distinct database URL. When several roles name one URL they share one pool,
 * which carries the first role's name; `aihub_postgres_pool_role` lists every
 * role the pool serves. `admission` names the separately reserved pool, not
 * another role budget. `integration-test` labels database-lane fixture pools.
 */
export type PostgresConnectionRole =
  | 'runtime'
  | 'control-plane'
  | 'control-plane-read'
  | 'email-daily-budget';

export type PostgresPoolName =
  | PostgresConnectionRole
  | 'admission'
  | 'integration-test';

export interface PostgresPoolStatsSample {
  readonly pool: PostgresPoolName;
  /** The connection roles this pool serves; several share one pool. */
  readonly roles: readonly PostgresConnectionRole[];
  readonly total: number;
  readonly idle: number;
  readonly waiting: number;
}

type PostgresPoolStatsSource = () => readonly PostgresPoolStatsSample[];

let postgresPoolStatsSource: PostgresPoolStatsSource | undefined;
let pending: Promise<void> | undefined;

/**
 * One sample per scrape pass: the four pool gauges share a single-flight
 * read, so the source is sampled once instead of once per gauge (#1658),
 * mirroring the email outbox backlog metric.
 */
export async function refreshPostgresPoolStats(): Promise<void> {
  const currentSource = postgresPoolStatsSource;
  if (currentSource === undefined) return Promise.resolve();
  pending ??= (async () => {
    const startedAt = performance.now();
    try {
      const samples = currentSource();
      if (postgresPoolStatsSource !== currentSource) return;
      postgresPoolTotal.reset();
      postgresPoolIdle.reset();
      postgresPoolWaiting.reset();
      postgresPoolRole.reset();
      for (const sample of samples) {
        postgresPoolTotal.set({ pool: sample.pool }, sample.total);
        postgresPoolIdle.set({ pool: sample.pool }, sample.idle);
        postgresPoolWaiting.set({ pool: sample.pool }, sample.waiting);
        for (const role of sample.roles) {
          postgresPoolRole.set({ pool: sample.pool, role }, 1);
        }
      }
      recordMetricsCollectorRun(
        'postgres_pool',
        'success',
        performance.now() - startedAt,
      );
    } catch {
      postgresPoolTotal.reset();
      postgresPoolIdle.reset();
      postgresPoolWaiting.reset();
      postgresPoolRole.reset();
      recordMetricsCollectorRun(
        'postgres_pool',
        'failure',
        performance.now() - startedAt,
      );
    }
  })().finally(() => {
    pending = undefined;
  });
  return pending;
}

const postgresPoolTotal = new Gauge({
  name: 'aihub_postgres_pool_total',
  help: 'Total PostgreSQL clients in each application pool.',
  labelNames: ['pool'],
  registers: [registry],
});

const postgresPoolIdle = new Gauge({
  name: 'aihub_postgres_pool_idle',
  help: 'Idle PostgreSQL clients in each application pool.',
  labelNames: ['pool'],
  registers: [registry],
});

const postgresPoolWaiting = new Gauge({
  name: 'aihub_postgres_pool_waiting',
  help: 'Requests waiting for a PostgreSQL client in each application pool.',
  labelNames: ['pool'],
  registers: [registry],
});

// One series per pool and role it serves, always 1. The counts above belong to
// the pool, so a pool shared by three roles reports once; this is how a
// dashboard reads "the runtime pool is also the control-plane pool" without the
// counts being summed three times.
const postgresPoolRole = new Gauge({
  name: 'aihub_postgres_pool_role',
  help: 'Connection roles served by each application pool.',
  labelNames: ['pool', 'role'],
  registers: [registry],
});

export function setPostgresPoolStatsSource(
  source: PostgresPoolStatsSource | undefined,
): void {
  postgresPoolStatsSource = source;
  if (source === undefined) {
    postgresPoolTotal.reset();
    postgresPoolIdle.reset();
    postgresPoolWaiting.reset();
    postgresPoolRole.reset();
  }
}

export function recordPostgresPoolError(
  pool: PostgresPoolName,
  errorCode: unknown,
): string {
  const sqlstateClass =
    typeof errorCode === 'string' && /^[A-Z0-9]{5}$/.test(errorCode)
      ? errorCode.slice(0, 2)
      : 'unknown';
  postgresPoolErrorsTotal.inc({ pool, sqlstate_class: sqlstateClass });
  return sqlstateClass;
}
