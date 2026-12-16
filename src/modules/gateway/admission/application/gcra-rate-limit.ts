import { jitteredRetryAfterMs } from '@/common/errors/retry-jitter';

import { RATE_WINDOW_MS } from './rate-limit-window';
import type { RateLimitDecision, RateLimitStanding } from './rate-limiter.port';

/**
 * Evaluation prototype for #1032: the pure GCRA arithmetic beside the
 * fixed-window policy in `rate-limit-window.ts`. Nothing in production imports
 * this file; ADR-0269 records the decision and the measured comparison.
 *
 * Conventions, chosen so the prototype can be compared with the current
 * one-minute allowance:
 *
 * - The authoritative clock is Redis `TIME`, in integer microseconds since the
 *   Unix epoch. Microseconds keep a non-divisible limit (for example 7 rpm)
 *   from rounding the emission interval by more than one unit; conversion to
 *   the millisecond public contract rounds waits up, never down.
 * - The sustained rate is `limit` units per `RATE_WINDOW_MS`. One unit costs
 *   `emissionIntervalUs = ceil(RATE_WINDOW_US / limit)`, so the effective
 *   sustained rate never exceeds the declared limit.
 * - The burst allowance defaults to the minute's limit: `burstUnits = limit`.
 *   Its tolerance is `(burstUnits - 1) * emissionIntervalUs`, so a fresh key
 *   can spend `limit` unit-cost requests at once (the same instant capacity a
 *   fixed window has) and the (limit + 1)-th waits one emission interval.
 * - A request costs an integer number of units, default 1. Cost `c` is
 *   conforming only when `max(tat, now) + (c - 1) * T <= now + tolerance`,
 *   which is the arrival envelope `A(delta) <= burstUnits + rate * delta`
 *   counted in units; a cost above `burstUnits` can never fit and is rejected
 *   as invalid input. A refused request never advances the theoretical
 *   arrival time, so repeated refusals cannot push out an admissible request.
 */
export const MICROS_PER_MILLI = 1_000;
export const RATE_WINDOW_US = RATE_WINDOW_MS * MICROS_PER_MILLI;

export interface GcraParameters {
  readonly limit: number;
  readonly burstUnits: number;
  /** T: microseconds one unit of cost occupies. */
  readonly emissionIntervalUs: number;
  /** Tau: how far ahead of now the TAT may sit and still admit a unit request. */
  readonly toleranceUs: number;
}

export interface GcraEvaluation {
  readonly allowed: boolean;
  /** Microseconds until this request is admissible; 0 when admitted. */
  readonly retryInUs: number;
  /** The TAT after this request; unchanged when refused. */
  readonly theoreticalArrivalUs: number;
  readonly standing: RateLimitStanding;
}

function requireSafeInteger(
  value: number,
  name: string,
  minimum: number,
): void {
  if (!Number.isSafeInteger(value) || value < minimum) {
    throw new RangeError(`${name} must be an integer >= ${minimum}`);
  }
}

/**
 * Derives the GCRA constants for one per-minute allowance. `burstUnits` may
 * only lower the instant allowance: a burst larger than the minute's limit
 * would admit more than the declared allowance inside one window.
 */
export function gcraParameters(
  limitPerMinute: number,
  burstUnits: number = limitPerMinute,
): GcraParameters {
  requireSafeInteger(limitPerMinute, 'limitPerMinute', 1);
  requireSafeInteger(burstUnits, 'burstUnits', 1);
  if (burstUnits > limitPerMinute) {
    throw new RangeError('burstUnits must not exceed limitPerMinute');
  }
  const emissionIntervalUs = Math.ceil(RATE_WINDOW_US / limitPerMinute);
  const toleranceUs = (burstUnits - 1) * emissionIntervalUs;
  if (
    !Number.isSafeInteger(emissionIntervalUs) ||
    !Number.isSafeInteger(toleranceUs) ||
    !Number.isSafeInteger(burstUnits * emissionIntervalUs)
  ) {
    throw new RangeError('GCRA parameters exceed the safe integer range');
  }
  return { limit: limitPerMinute, burstUnits, emissionIntervalUs, toleranceUs };
}

/**
 * Evaluates one request against the state. `theoreticalArrivalUs` is the
 * retained TAT, or undefined for a key with no retained state (equivalent to
 * an empty bucket at `nowUs`).
 */
export function evaluateGcra(
  parameters: GcraParameters,
  theoreticalArrivalUs: number | undefined,
  nowUs: number,
  costUnits = 1,
): GcraEvaluation {
  requireSafeInteger(nowUs, 'nowUs', 0);
  requireSafeInteger(costUnits, 'costUnits', 1);
  if (theoreticalArrivalUs !== undefined) {
    requireSafeInteger(theoreticalArrivalUs, 'theoreticalArrivalUs', 0);
  }

  const { emissionIntervalUs, toleranceUs, burstUnits, limit } = parameters;
  if (costUnits > burstUnits) {
    throw new RangeError('costUnits must not exceed burstUnits');
  }
  const tat = theoreticalArrivalUs ?? nowUs;
  const effectiveTat = Math.max(tat, nowUs);
  const requiredUs = effectiveTat + (costUnits - 1) * emissionIntervalUs;
  if (!Number.isSafeInteger(requiredUs)) {
    throw new RangeError(
      'GCRA theoretical arrival time exceeds the safe range',
    );
  }
  const allowed = requiredUs <= nowUs + toleranceUs;
  const nextTat = allowed ? effectiveTat + costUnits * emissionIntervalUs : tat;
  if (!Number.isSafeInteger(nextTat)) {
    throw new RangeError(
      'GCRA theoretical arrival time exceeds the safe range',
    );
  }

  const immediateUnits =
    Math.floor((nowUs + toleranceUs - nextTat) / emissionIntervalUs) + 1;
  const remaining = Math.min(burstUnits, Math.max(0, immediateUnits));
  const resetInMs = Math.min(
    RATE_WINDOW_MS,
    Math.max(1, Math.ceil((nextTat - nowUs) / 1_000)),
  );

  return {
    allowed,
    retryInUs: allowed ? 0 : requiredUs - nowUs - toleranceUs,
    theoreticalArrivalUs: nextTat,
    standing: { limit, remaining, resetInMs },
  };
}

/**
 * Maps an evaluation to the existing `RateLimitDecision` contract. A refusal
 * keeps the fixed-window jitter (0-999 ms added on top of the wait), so a
 * GCRA adoption would not change the public retry hint shape.
 */
export function gcraRateLimitDecision(
  evaluation: GcraEvaluation,
  random: () => number,
): RateLimitDecision {
  if (evaluation.allowed) {
    return { allowed: true, standing: evaluation.standing };
  }
  const waitMs = Math.ceil(evaluation.retryInUs / 1_000);
  return {
    allowed: false,
    retryAfterMs: jitteredRetryAfterMs(waitMs, random),
    standing: evaluation.standing,
  };
}
