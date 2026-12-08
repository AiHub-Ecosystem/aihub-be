import { isRecord } from '@/common/is-record';
import type { PostgresBreakerState } from '@/common/observability/metrics/postgres-pool-resilience-metrics';

/**
 * Decorrelated jitter (#1608): each wait is drawn from `[base, previous * 3]`
 * and capped, so replicas that failed together drift apart instead of
 * retrying on the same schedule. The whole retry chain stays inside one
 * request's acquisition deadline, so the cap is far below a second.
 */
export const BACKOFF_BASE_MS = 10;
export const BACKOFF_CAP_MS = 100;

export function nextBackoffMs(
  previousMs: number,
  random: () => number = Math.random,
): number {
  const upper = Math.min(
    BACKOFF_CAP_MS,
    Math.max(previousMs, BACKOFF_BASE_MS) * 3,
  );
  return Math.floor(BACKOFF_BASE_MS + random() * (upper - BACKOFF_BASE_MS + 1));
}

/**
 * A connection error worth retrying: no SQLSTATE (socket error, timeout) or one
 * about the server being down, full, or dropping us. A rejected login or
 * another statement-level code would fail the same way again.
 */
export function isRetryableConnectError(error: unknown): boolean {
  const code = isRecord(error) && 'code' in error ? error['code'] : undefined;
  return !(
    typeof code === 'string' &&
    /^[0-9A-Z]{5}$/.test(code) &&
    !/^(08|53|57)/.test(code)
  );
}

/** Consecutive acquisition failures that trip the breaker. */
export const BREAKER_FAILURE_THRESHOLD = 5;
/** How long the breaker sheds before it lets one probe through. */
export const BREAKER_COOLDOWN_MS = 1_000;

/**
 * The monotonic clock the shared pool measures local durations with.
 * `performance.now()` never steps with the wall clock, so deadlines derived
 * from it keep their elapsed meaning across NTP corrections (#2167).
 */
export function monotonicNow(): number {
  return performance.now();
}

/**
 * Sheds acquisitions once the pool stops handing out connections (#1608).
 * Closed → open after consecutive failures; after a jittered cooldown one
 * probe goes through (half-open) and its result closes or re-opens the
 * breaker. Without it every request would queue behind a dead database until
 * its own deadline, keeping a promise and a timer alive for each.
 *
 * `admit()` returns the generation the checkout was admitted in. Opening the
 * breaker starts a new generation, so a checkout admitted before the open can
 * no longer change the state or the failure count (#2241). Comparing
 * generations, rather than the current state, keeps a stale completion from
 * being mistaken for the current half-open probe when callbacks cross cycles.
 */
export class PoolStarvationBreaker {
  private state: PostgresBreakerState = 'closed';
  private failures = 0;
  private reopenAt = 0;
  private probing = false;
  private generation = 1;

  constructor(
    private readonly onChange: (state: PostgresBreakerState) => void,
    private readonly now: () => number = monotonicNow,
    private readonly random: () => number = Math.random,
  ) {}

  /** The current generation, or undefined when the request is shed. */
  admit(): number | undefined {
    if (this.state === 'open') {
      if (this.now() < this.reopenAt) return undefined;
      this.enter('half_open');
    }
    if (this.state === 'half_open') {
      if (this.probing) return undefined;
      this.probing = true;
    }
    return this.generation;
  }

  /** Closes the breaker only for a checkout of the current generation. */
  success(generation: number | undefined): void {
    if (generation !== this.generation) return;
    this.failures = 0;
    this.probing = false;
    if (this.state !== 'closed') this.enter('closed');
  }

  /** Returns true when this generation's failure opened the breaker. */
  failure(generation: number | undefined): boolean {
    if (generation !== this.generation) return false;
    if (this.state === 'open') return false;
    this.failures += 1;
    if (this.state === 'closed' && this.failures < BREAKER_FAILURE_THRESHOLD) {
      return false;
    }
    this.probing = false;
    this.reopenAt = this.now() + BREAKER_COOLDOWN_MS * (1 + this.random() / 2);
    this.generation += 1;
    this.enter('open');
    return true;
  }

  private enter(state: PostgresBreakerState): void {
    this.state = state;
    this.onChange(state);
  }
}
