import { setTimeout as delay } from 'node:timers/promises';

import { timeoutError } from '@/common/errors/app-error';
import type {
  AiServiceRecoveryGatePermit,
  AiServiceRecoveryGatePort,
  AiServiceRecoveryPool,
} from '@/modules/gateway/dispatch/application/policy/ai-service-recovery-gate.port';
import { recoveryRampRefusal } from '@/modules/gateway/dispatch/application/policy/local-admission-refusal';

import { markNotDispatched } from './downstream-http-errors';

/**
 * How long the pre-send hook may hold a recovery permit. Starts held within it
 * can bunch by at most the phase rate times this age.
 */
export const RECOVERY_PERMIT_MAX_HOLD_MS = 50;

export async function acquireRecoveryPermit(
  recoveryPool: AiServiceRecoveryPool | undefined,
  recoveryGate: AiServiceRecoveryGatePort | undefined,
  options: { readonly deadlineMs: number; readonly signal: AbortSignal },
  waitedMs: number,
): Promise<
  | {
      readonly permit: AiServiceRecoveryGatePermit;
      readonly deadlineMs: number;
    }
  | undefined
> {
  if (
    recoveryPool === undefined ||
    recoveryGate?.isEnabled(recoveryPool) !== true
  ) {
    return undefined;
  }
  const gateStartedAt = performance.now();
  const decision = await recoveryGate.acquire(recoveryPool);
  const gateWaitedMs = performance.now() - gateStartedAt;
  if (!decision.allowed) {
    throw markNotDispatched(recoveryRampRefusal(decision.retryAfterMs));
  }
  const remainingMs = options.deadlineMs - waitedMs - gateWaitedMs;
  // The permit is already spent; stop before anything is marked as
  // dispatched if the wait consumed the request's remaining budget.
  if (options.signal.aborted || remainingMs <= 0) {
    throw markNotDispatched(timeoutError(options.signal.reason));
  }
  return {
    permit: decision.permit,
    deadlineMs: Math.max(1, Math.ceil(remainingMs)),
  };
}

/**
 * A permit authorizes one start now and cannot be banked (ADR-0201), so one
 * the hook held too long is dropped for a new one. The hook has already
 * recorded the dispatch, so this waits for capacity instead of refusing.
 */
export async function renewRecoveryPermit(
  recoveryGate: AiServiceRecoveryGatePort,
  pool: AiServiceRecoveryPool,
  signal: AbortSignal,
  deadlineAt: number,
): Promise<AiServiceRecoveryGatePermit> {
  const expired = () => signal.aborted || performance.now() >= deadlineAt;
  while (!expired()) {
    const decision = await recoveryGate.acquire(pool);
    if (expired()) break;
    if (decision.allowed) return decision.permit;
    // An abort ends the wait early and the loop condition then stops it.
    await delay(decision.retryAfterMs, undefined, { signal }).catch(
      () => undefined,
    );
  }
  throw markNotDispatched(timeoutError(signal.reason));
}
