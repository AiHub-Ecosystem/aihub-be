import type { PoolConfig } from 'pg';

// Every local duration below uses the monotonic clock (#2167), so wall-clock
// steps cannot move a checkout's budget. Business timestamps keep their sources.

export type PostgresTimeouts = Pick<
  PoolConfig,
  'statement_timeout' | 'lock_timeout' | 'idle_in_transaction_session_timeout'
>;

export const REQUEST_POSTGRES_TIMEOUTS = {
  statement_timeout: 4_000,
  lock_timeout: 1_000,
  idle_in_transaction_session_timeout: 10_000,
} as const satisfies PostgresTimeouts;

/** How long past statement_timeout the client waits before giving up itself. */
export const QUERY_TIMEOUT_MARGIN_MS = 1_000;

/**
 * Leaves time for PgBouncer's queue timeout and the HTTP error response.
 *
 * This is the wait for a slot only. ADR-0103 asks a saturated database to
 * fail within one second, so a request that never gets a slot ends here, well
 * inside that ceiling.
 */
export const POSTGRES_ACQUISITION_TIMEOUT_MS = 250;

/**
 * What an opening connection gets, once it holds a slot.
 *
 * A queued request must give up in 250 ms, but that budget is for waiting, not
 * for a TCP, TLS, and authentication handshake. Cutting the handshake there
 * answered `503 DATABASE_UNAVAILABLE` while PostgreSQL was healthy: the server
 * logged `connection authorized`, then `could not receive data from client:
 * Connection reset by peer` in the same second as the refusal. Observed
 * durations on the production host ran to 2656 ms, and the request deadline is
 * 5000 ms, so the attempt is bounded well inside it.
 *
 * Only the first attempt gets this much, so ADR-0103's one-second bound does
 * not cover a healthy first handshake. A retry follows a failed attempt, so it
 * is bounded by the one-second `POSTGRES_RETRY_CEILING_MS` instead (#2023).
 */
export const POSTGRES_CONNECT_TIMEOUT_MS = 3_000;

/**
 * The latest a retried attempt may still hold its slot, counted from the moment
 * the request was made (#2023).
 *
 * Three budgets, in order: a request waits at most 250 ms for a slot
 * (`POSTGRES_ACQUISITION_TIMEOUT_MS`); its first attempt may then take 3 s to
 * open a connection (`POSTGRES_CONNECT_TIMEOUT_MS`); a retry only starts inside
 * the 250 ms mark and must finish by this ceiling. ADR-0103 requires a
 * saturated or unreachable database to fail closed within one second, and a
 * first attempt that already failed is evidence the database is unhealthy, so
 * the retry does not earn another 3 s handshake. Without the cap a retry
 * admitted at 245 ms ran a full handshake and held the slot for about 3.25 s.
 */
export const POSTGRES_RETRY_CEILING_MS = 1_000;

export const OPERATOR_POSTGRES_TIMEOUTS = {
  statement_timeout: 300_000,
  lock_timeout: 30_000,
  idle_in_transaction_session_timeout: 60_000,
} as const satisfies PostgresTimeouts;
