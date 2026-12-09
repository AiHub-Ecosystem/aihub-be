import { Counter, Gauge } from '@prometheus-io/client';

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
 * role the pool serves. `integration-test` labels the pools database-lane specs
 * open for themselves.
 */
export type PostgresConnectionRole =
  | 'runtime'
  | 'control-plane'
  | 'control-plane-read'
  | 'email-daily-budget';

export type PostgresPoolName = PostgresConnectionRole | 'integration-test';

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

function readPostgresPoolStats(
  gauge: Gauge<'pool'>,
  value: 'total' | 'idle' | 'waiting',
): void {
  gauge.reset();
  try {
    for (const sample of postgresPoolStatsSource?.() ?? []) {
      gauge.set({ pool: sample.pool }, sample[value]);
    }
  } catch {
    gauge.reset();
  }
}

const postgresPoolTotal = new Gauge({
  name: 'aihub_postgres_pool_total',
  help: 'Total PostgreSQL clients in each application pool.',
  labelNames: ['pool'],
  registers: [registry],
  collect() {
    readPostgresPoolStats(this, 'total');
  },
});

const postgresPoolIdle = new Gauge({
  name: 'aihub_postgres_pool_idle',
  help: 'Idle PostgreSQL clients in each application pool.',
  labelNames: ['pool'],
  registers: [registry],
  collect() {
    readPostgresPoolStats(this, 'idle');
  },
});

const postgresPoolWaiting = new Gauge({
  name: 'aihub_postgres_pool_waiting',
  help: 'Requests waiting for a PostgreSQL client in each application pool.',
  labelNames: ['pool'],
  registers: [registry],
  collect() {
    readPostgresPoolStats(this, 'waiting');
  },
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
  collect() {
    this.reset();
    try {
      for (const sample of postgresPoolStatsSource?.() ?? []) {
        for (const role of sample.roles) {
          this.set({ pool: sample.pool, role }, 1);
        }
      }
    } catch {
      this.reset();
    }
  },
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
