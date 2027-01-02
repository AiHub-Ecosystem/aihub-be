import { AppError } from '@/common/errors/app-error';

/** A start the shared AI Service recovery ramp refused before any HTTP call. */
export const RECOVERY_RAMP_REFUSAL_DIAGNOSTIC =
  'ai_service:recovery_ramp_refused';

/** A call refused locally because the operation's circuit breaker is open. */
export const BREAKER_OPEN_REFUSAL_DIAGNOSTIC = 'ai_service:breaker_open';

// Refusals made by AIHUB before a request reaches the wire. They say nothing
// about the AI Service, so the circuit breaker treats them as neutral.
const LOCAL_REFUSAL_DIAGNOSTICS = new Set([
  'ai_service:bulkhead_exhausted',
  'dispatch:fair_share_exceeded',
  RECOVERY_RAMP_REFUSAL_DIAGNOSTIC,
  BREAKER_OPEN_REFUSAL_DIAGNOSTIC,
]);

export function isLocalAdmissionRefusal(error: unknown): boolean {
  return (
    error instanceof AppError &&
    error.diagnostic !== undefined &&
    LOCAL_REFUSAL_DIAGNOSTICS.has(error.diagnostic)
  );
}

export function recoveryRampRefusal(retryAfterMs: number): AppError {
  return new AppError({
    code: 'AI_SERVICE_UNAVAILABLE',
    message: 'AI service is temporarily unavailable',
    retryable: true,
    retryAfterMs: Math.max(1, Math.ceil(retryAfterMs)),
    localRefusal: true,
    diagnostic: RECOVERY_RAMP_REFUSAL_DIAGNOSTIC,
  });
}
