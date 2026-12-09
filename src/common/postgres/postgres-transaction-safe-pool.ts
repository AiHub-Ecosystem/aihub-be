import { internalError } from '@/common/errors/app-error';
import { Logger } from '@nestjs/common';
import { Pool, type PoolClient, type PoolConfig } from 'pg';

import type { PostgresPoolName } from '@/common/observability/metrics/metrics';
import {
  type PostgresBreakerState,
  observePostgresConnectRetry,
  observePostgresConnectRetryLatency,
  recordPostgresBreakerTransition,
  recordPostgresPoolShed,
} from '@/common/observability/metrics/postgres-pool-resilience-metrics';
import {
  PoolStarvationBreaker,
  isRetryableConnectError,
  monotonicNow,
  nextBackoffMs,
} from './postgres-pool-backoff';
import { postgresPoolRoles } from './postgres-pool-registry';
import {
  POSTGRES_ACQUISITION_TIMEOUT_MS,
  POSTGRES_CONNECT_TIMEOUT_MS,
  POSTGRES_RETRY_CEILING_MS,
} from './postgres-pool-timeouts';
import {
  postgresSessionUnavailable,
  utcPostgresConfig,
  verifyPostgresUtc,
} from './postgres-session';

const logger = new Logger('PostgresPool');

type PoolConnectCallback = (
  error: Error | undefined,
  client: PoolClient | undefined,
  done: (release?: Error | boolean) => void,
) => void;

/**
 * A pool that never lends out a connection still inside a transaction (#1285).
 *
 * A client-side query timeout rejects the caller but leaves the server
 * transaction open, and the Prisma adapter then releases the connection as
 * healthy. The next borrower would run inside that transaction and could
 * commit a failed request's writes, or hold its locks. A connection whose last
 * ready-for-query status is not idle is therefore destroyed when it is
 * released: closing the socket makes PostgreSQL roll back and free its locks.
 * Nothing is retried once a query has run; the caller already holds its error.
 *
 * Opening a connection is retried (#1608): a failed attempt waits a
 * decorrelated jittered delay and tries again, starting inside the request's
 * acquisition deadline and finishing by its one-second retry ceiling (#2023). Requests that finally fail feed a starvation breaker; while it is
 * open, new and queued requests are refused at once instead of waiting.
 */
export class TransactionSafePool extends Pool {
  private readonly verified = new WeakSet<PoolClient>();
  private readonly maxConnections: number;
  private readonly maxWaiters: number;
  private readonly waiting: PendingConnect[] = [];
  private active = 0;
  private readonly breaker: PoolStarvationBreaker;

  constructor(
    config: PoolConfig,
    private readonly poolName: PostgresPoolName,
    private readonly onDiscard: (
      client: PoolClient,
      transactionStatus: string,
    ) => void,
  ) {
    super(utcPostgresConfig(config));
    this.breaker = new PoolStarvationBreaker((state) =>
      this.onBreakerChange(state),
    );
    this.maxConnections = config.max ?? 10;
    this.maxWaiters = this.maxConnections;
    Object.defineProperty(this, 'waitingCount', {
      get: () => this.waiting.length,
    });
  }

  override connect(): Promise<PoolClient>;
  override connect(callback: PoolConnectCallback): void;
  override connect(
    callback?: PoolConnectCallback,
  ): Promise<PoolClient> | undefined {
    return this.requestConnection(callback);
  }

  private requestConnection(
    callback?: PoolConnectCallback,
  ): Promise<PoolClient> | undefined {
    let resolvePromise: ((client: PoolClient) => void) | undefined;
    let rejectPromise: ((error: Error) => void) | undefined;
    const promise =
      callback === undefined
        ? new Promise<PoolClient>((resolve, reject) => {
            resolvePromise = resolve;
            rejectPromise = reject;
          })
        : undefined;

    const request: PendingConnect = {
      admission: this.breaker.admit(),
      callback,
      resolve: resolvePromise,
      reject: rejectPromise,
      settled: false,
      started: false,
      attempts: 0,
      backoffMs: 0,
      retryTimer: undefined,
      refuseVerification: undefined,
      expiresAt: monotonicNow() + POSTGRES_ACQUISITION_TIMEOUT_MS,
      deadline: monotonicNow() + POSTGRES_ACQUISITION_TIMEOUT_MS,
      ceiling: monotonicNow() + POSTGRES_RETRY_CEILING_MS,
      timer: setTimeout(
        () => this.expire(request),
        POSTGRES_ACQUISITION_TIMEOUT_MS,
      ),
    };

    if (request.admission === undefined) {
      this.shed(request);
    } else if (this.active < this.maxConnections) {
      this.start(request);
    } else if (this.waiting.length < this.maxWaiters) {
      this.waiting.push(request);
    } else {
      this.fail(request, poolAcquisitionTimeout());
    }

    return promise;
  }

  private start(request: PendingConnect): void {
    if (request.settled) return;
    request.started = true;
    this.active += 1;
    // The deadline covered the wait for a slot. Now that the slot is held, the
    // attempt gets its own budget so a slow handshake is not mistaken for a
    // database outage.
    clearTimeout(request.timer);
    request.expiresAt = monotonicNow() + POSTGRES_CONNECT_TIMEOUT_MS;
    request.timer = setTimeout(
      () => this.expire(request),
      POSTGRES_CONNECT_TIMEOUT_MS,
    );
    this.attempt(request);
  }

  /**
   * A retry may hold the slot only until the request's ceiling (#2023). The
   * request expires with it, so the caller and the connecting socket give up
   * together and the slot is not held for a further handshake budget.
   */
  private capRetry(request: PendingConnect): void {
    const remaining = Math.max(1, request.ceiling - monotonicNow());
    this.options.connectionTimeoutMillis = remaining;
    // The ceiling is always earlier than the first attempt's 3 s expiry, which
    // counts from a slot held no earlier than the request was made.
    clearTimeout(request.timer);
    request.expiresAt = request.ceiling;
    request.timer = setTimeout(() => this.expire(request), remaining);
  }

  private attempt(request: PendingConnect): void {
    // A retry resumed at/after its admission deadline (#2167) is refused with
    // P2024 before any driver connection starts, even if its timer has not run.
    if (request.attempts > 0 && monotonicNow() >= request.deadline) {
      this.failStartedRequest(request);
      return;
    }
    const attemptStarted = monotonicNow();
    const retried = request.attempts > 0;
    request.attempts += 1;

    const onConnect: PoolConnectCallback = (error, client, done) => {
      if (!request.settled && monotonicNow() >= request.expiresAt)
        this.expire(request);
      if (request.settled) {
        if (client !== undefined) done(true);
        this.releaseSlot();
        return;
      }
      if (retried && (client === undefined || this.verified.has(client))) {
        this.observe(() =>
          observePostgresConnectRetryLatency(
            this.poolName,
            client === undefined ? 'failure' : 'success',
            monotonicNow() - attemptStarted,
          ),
        );
      }
      if (error !== undefined || client === undefined) {
        const failure = error ?? poolAcquisitionTimeout();
        const delay = nextBackoffMs(request.backoffMs);
        if (
          isRetryableConnectError(failure) &&
          monotonicNow() + delay < request.deadline
        ) {
          request.backoffMs = delay;
          this.observe(() => observePostgresConnectRetry(this.poolName, delay));
          // The request keeps its slot, so retries never exceed `max`.
          request.retryTimer = setTimeout(() => {
            request.retryTimer = undefined;
            this.attempt(request);
          }, delay);
          return;
        }
        this.failStartedRequest(request, failure);
        return;
      }
      if (!this.verified.has(client)) {
        request.refuseVerification = () => {
          this.reportVerification('timeout');
          done(true);
          this.releaseSlot();
        };
        void this.verify(request, client, done, onConnect);
        return;
      }
      clearTimeout(request.timer);
      request.settled = true;
      this.breaker.success(request.admission);
      const guarded = this.guard(client, () => this.releaseSlot());
      request.callback?.(undefined, guarded, (releaseError) => {
        guarded.release(releaseError);
      });
      request.resolve?.(guarded);
    };

    // pg-pool reads its connect timeout when it creates the client, so a retry
    // gets a shorter one for this call only.
    // ponytail: if pg-pool queues the connect at its client maximum, it creates
    // the client later and reads the restored value; the slot gate makes that
    // rare. Override newClient if it ever matters.
    const handshakeMs = this.options.connectionTimeoutMillis;
    if (retried) this.capRetry(request);
    try {
      // pg-pool's own query() borrows through this callback form.
      super.connect(onConnect);
    } finally {
      this.options.connectionTimeoutMillis = handshakeMs;
    }
  }

  private async verify(
    request: PendingConnect,
    client: PoolClient,
    done: (release?: Error | boolean) => void,
    onConnect: PoolConnectCallback,
  ): Promise<void> {
    const reason = await verifyPostgresUtc(client);
    if (request.settled) return;
    if (monotonicNow() >= request.expiresAt) {
      this.expire(request);
      return;
    }
    request.refuseVerification = undefined;
    if (reason !== undefined) {
      this.reportVerification(reason);
      done(true);
      onConnect(postgresSessionUnavailable(), undefined, () => undefined);
    } else {
      this.verified.add(client);
      onConnect(undefined, client, done);
    }
  }

  private expire(request: PendingConnect): void {
    if (request.settled) return;
    // Leave the queue before feeding the breaker, or an opening breaker's
    // drain would shed this same request and settle it twice.
    if (!request.started) {
      const index = this.waiting.indexOf(request);
      if (index >= 0) this.waiting.splice(index, 1);
    }
    this.beginFailure(request);
    request.refuseVerification?.();
    request.refuseVerification = undefined;
    if (request.retryTimer !== undefined) {
      // Between attempts no connect callback is pending to give the slot back.
      clearTimeout(request.retryTimer);
      request.retryTimer = undefined;
      this.releaseSlot();
    }
    this.deliverError(request, poolAcquisitionTimeout());
  }

  /** Settles a request failed once, clears its timer, and feeds the breaker. */
  private beginFailure(request: PendingConnect): void {
    request.settled = true;
    clearTimeout(request.timer);
    if (!this.breaker.failure(request.admission)) return;
    for (const waiter of this.waiting.splice(0)) this.shed(waiter);
  }

  private shed(request: PendingConnect): void {
    this.observe(() => recordPostgresPoolShed(this.poolName));
    this.fail(request, poolAcquisitionTimeout());
  }

  private reportVerification(
    reason: 'mismatch' | 'query_failure' | 'timeout',
  ): void {
    this.observe(() =>
      logger.warn({
        event: 'postgres_session_verification_failed',
        pool: this.poolName,
        roles: postgresPoolRoles(this),
        reason,
      }),
    );
  }

  private onBreakerChange(state: PostgresBreakerState): void {
    this.observe(() => recordPostgresBreakerTransition(this.poolName, state));
    try {
      logger.warn({
        event: 'postgres_pool_breaker',
        pool: this.poolName,
        state,
      });
    } catch {
      // An observability failure must not change the breaker.
    }
  }

  private observe(record: () => void): void {
    try {
      record();
    } catch {
      // An observability failure must not fail a connection request.
    }
  }

  private fail(request: PendingConnect, error: Error): void {
    clearTimeout(request.timer);
    request.settled = true;
    this.deliverError(request, error);
  }

  private deliverError(request: PendingConnect, error: Error): void {
    if (request.callback !== undefined) {
      request.callback(error, undefined, () => undefined);
    } else {
      request.reject?.(error);
    }
  }

  /**
   * Returns a held slot, reserving queued borrowers in FIFO order before
   * notifying expired ones: an expired waiter's synchronous callback may
   * re-enter pool.connect() and must not steal the freed slot. */
  private releaseSlot(): void {
    this.active -= 1;
    const expired: PendingConnect[] = [];
    for (;;) {
      if (this.active >= this.maxConnections) break;
      const next = this.waiting.shift();
      if (next === undefined) break;
      if (monotonicNow() >= next.deadline) {
        this.beginFailure(next);
        expired.push(next);
        continue;
      }
      this.start(next);
    }
    for (const request of expired)
      this.deliverError(request, poolAcquisitionTimeout());
  }

  /**
   * Settles a request that already holds a slot and returns its slot once.
   * The original connection error is preserved when given; otherwise the
   * request fails with the P2024 acquisition timeout.
   */
  private failStartedRequest(request: PendingConnect, error?: Error): void {
    this.beginFailure(request);
    this.releaseSlot();
    this.deliverError(request, error ?? poolAcquisitionTimeout());
  }

  private guard(client: PoolClient, onRelease: () => void): PoolClient {
    const release = client.release.bind(client);
    let released = false;
    const releaseSlot = (): void => {
      if (released) return;
      released = true;
      onRelease();
    };
    const releaseOnce = (call: () => void): void => {
      try {
        call();
      } finally {
        releaseSlot();
      }
    };
    client.release = (error?: Error | boolean): void => {
      if (error !== undefined && error !== false) {
        releaseOnce(() => release(error));
        return;
      }
      const status = client.getTransactionStatus();
      if (status !== 'I') this.onDiscard(client, status ?? 'unknown');
      const msg = 'PostgreSQL connection left a transaction open';
      releaseOnce(() =>
        status === 'I' ? release() : release(internalError(msg)),
      );
    };
    return client;
  }
}

interface PendingConnect {
  /** The breaker generation that admitted this checkout (#2241). */
  readonly admission: number | undefined;
  readonly callback: PoolConnectCallback | undefined;
  readonly resolve: ((client: PoolClient) => void) | undefined;
  readonly reject: ((error: Error) => void) | undefined;
  /** The wait-for-slot timer, replaced by the connect budget once started. */
  timer: ReturnType<typeof setTimeout>;
  /** When the request's acquisition budget, retries included, runs out. */
  readonly deadline: number;
  /** The latest a retried attempt may hold the slot, from request creation. */
  readonly ceiling: number;
  settled: boolean;
  started: boolean;
  attempts: number;
  backoffMs: number;
  retryTimer: ReturnType<typeof setTimeout> | undefined;
  refuseVerification: (() => void) | undefined;
  expiresAt: number;
}

function poolAcquisitionTimeout(): Error {
  const error =
    // app-error-check: allow pg-pool acquisition timeout must carry Prisma's P2024 code
    new Error('timeout exceeded when trying to connect');
  Object.assign(error, { code: 'P2024' });
  return error;
}
