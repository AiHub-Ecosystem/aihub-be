import { Logger } from '@nestjs/common';
import {
  type Pool,
  type PoolClient,
  type PoolConfig,
  type QueryConfig,
} from 'pg';

import {
  type PostgresConnectionRole,
  type PostgresPoolName,
  recordPostgresPoolError,
} from '@/common/observability/metrics/metrics';
import { registerPostgresPool } from './postgres-pool-registry';
import {
  OPERATOR_POSTGRES_TIMEOUTS,
  POSTGRES_ACQUISITION_TIMEOUT_MS,
  POSTGRES_CONNECT_TIMEOUT_MS,
  POSTGRES_RETRY_CEILING_MS,
  type PostgresTimeouts,
  QUERY_TIMEOUT_MARGIN_MS,
  REQUEST_POSTGRES_TIMEOUTS,
} from './postgres-pool-timeouts';
import { TransactionSafePool } from './postgres-transaction-safe-pool';

const logger = new Logger('PostgresPool');

export {
  OPERATOR_POSTGRES_TIMEOUTS,
  POSTGRES_ACQUISITION_TIMEOUT_MS,
  POSTGRES_CONNECT_TIMEOUT_MS,
  POSTGRES_RETRY_CEILING_MS,
  QUERY_TIMEOUT_MARGIN_MS,
  REQUEST_POSTGRES_TIMEOUTS,
  type PostgresTimeouts,
};

export function createPostgresPool(
  name: PostgresPoolName,
  config: PoolConfig,
  /** The connection roles the pool serves, reported beside its counts. */
  roles: readonly PostgresConnectionRole[] = [],
): Pool {
  // Clients whose own error was already counted.
  const erroredClients = new WeakSet<PoolClient>();
  const pool = new TransactionSafePool(
    config,
    name,
    (client, transactionStatus) => {
      // The connection is ended at once, so a driver error still on its way is
      // never emitted; the discard counts as the pool error unless the client
      // already reported one.
      try {
        if (!erroredClients.has(client)) {
          recordPostgresPoolError(name, undefined);
        }
      } catch {
        // An observability failure must not keep the connection in the pool.
      }
      try {
        logger.warn({
          event: 'postgres_connection_discarded',
          pool: name,
          transaction_status: transactionStatus,
        });
      } catch {
        // An observability failure must not keep the connection in the pool.
      }
    },
  );
  registerPostgresPool(pool, name, roles);
  const seenErrors = new WeakSet<Error>();

  const reportError = (error: Error): void => {
    if (seenErrors.has(error)) return;
    seenErrors.add(error);

    let sqlstateClass = 'unknown';
    try {
      sqlstateClass = recordPostgresPoolError(
        name,
        'code' in error ? error.code : undefined,
      );
    } catch {
      // An observability failure must not make a database error unhandled.
    }
    try {
      logger.error({
        event: 'postgres_pool_error',
        pool: name,
        sqlstate_class: sqlstateClass,
      });
    } catch {
      // An observability failure must not make a database error unhandled.
    }
  };

  pool.on('error', reportError);
  pool.on('connect', (client: PoolClient) => {
    client.on('error', (error: Error) => {
      erroredClients.add(client);
      reportError(error);
    });
  });

  return pool;
}

/**
 * Settings shared Prisma pools use across control-plane connection roles.
 * `max` is the connections the roles sharing the pool held apart.
 */
export function postgresPoolOptions(
  databaseUrl: string,
  max: number,
  timeouts: PostgresTimeouts = REQUEST_POSTGRES_TIMEOUTS,
  transactionPoolerEnabled = false,
  applicationName?: string,
): PoolConfig {
  const statementTimeoutMs = timeouts.statement_timeout;
  return {
    connectionString: databaseUrl,
    ...(applicationName === undefined
      ? {}
      : { application_name: applicationName }),
    max,
    // One connection stays past `idleTimeoutMillis`, so a caller spaced wider
    // than that gap (the 60 s Sandbox probe) does not pay a cold TCP, TLS, and
    // auth handshake inside its 250 ms acquisition budget.
    min: 1,
    // pg-pool applies this to its own client socket, so it bounds the handshake
    // rather than the wait for a slot; the two budgets are separate.
    connectionTimeoutMillis: POSTGRES_CONNECT_TIMEOUT_MS,
    idleTimeoutMillis: 30_000,
    // Transaction pooling gets server-side limits from PgBouncer's connect_query.
    ...(!transactionPoolerEnabled ? timeouts : {}),
    // statement_timeout is enforced by the server, so a server that stops
    // answering on an open connection would hold the query forever.
    ...(typeof statementTimeoutMs === 'number'
      ? { query_timeout: statementTimeoutMs + QUERY_TIMEOUT_MARGIN_MS }
      : {}),
  };
}

export async function checkPostgresPoolConnection(
  pool: Pool,
  timeoutMs: number,
): Promise<void> {
  // pg reads query_timeout at runtime; @types/pg only declares it on PoolConfig.
  await pool.query({
    text: 'SELECT 1',
    query_timeout: timeoutMs,
  } as QueryConfig);
}
