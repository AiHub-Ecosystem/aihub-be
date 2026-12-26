import { AppError } from '@/common/errors/app-error';
import type { ErrorCode } from '@/common/errors/error-code';

import type { AiServiceRecoveryGateOutcome } from './ai-service-recovery-gate.port';

export interface RecoveryFailureContext {
  /** The request's own deadline fired or undici's own timeout elapsed. */
  readonly providerTimeout: boolean;
  readonly responseStatus: number | undefined;
}

/**
 * How one AI Service answer moves the shared recovery ramp. Provider faults
 * reset it; a healthy answer (including a caller-side 4xx) is recovery
 * evidence; credential rejections are outside the ramp's accounting.
 */
export function recoveryOutcomeForStatus(
  status: number,
): AiServiceRecoveryGateOutcome | undefined {
  if (status >= 500 || status === 429 || status === 408) {
    return 'provider_failure';
  }
  if (status >= 200 && status < 400) return 'success';
  if (status >= 400 && status < 500 && status !== 401 && status !== 403) {
    return 'success';
  }
  return undefined;
}

/**
 * The gate agrees with the breaker: unreadable audio is the caller's file, not
 * a provider outage, even when the provider reports it with a 5xx status.
 */
export function recoveryOutcomeForResponse(
  status: number,
  providerErrorCode: ErrorCode | undefined,
): AiServiceRecoveryGateOutcome | undefined {
  if (providerErrorCode === 'AUDIO_UNREADABLE') return undefined;
  return recoveryOutcomeForStatus(status);
}

export function recoveryOutcomeForFailure(
  error: unknown,
  context: RecoveryFailureContext,
): AiServiceRecoveryGateOutcome | undefined {
  if (error instanceof AppError) {
    if (error.code === 'AUDIO_UNREADABLE') return undefined;
    if (error.code === 'AI_SERVICE_TIMEOUT') {
      return context.providerTimeout ? 'provider_failure' : undefined;
    }
    // The client only asks after the request was dispatched, so a transport
    // failure without a downstream status is the provider dropping the
    // connection, including a reset mid-body after a 2xx header.
    if (
      error.code === 'AI_SERVICE_UNAVAILABLE' &&
      error.downstreamStatus === undefined
    ) {
      return 'provider_failure';
    }
  }
  return context.responseStatus === undefined
    ? undefined
    : recoveryOutcomeForStatus(context.responseStatus);
}
