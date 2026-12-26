import { AppError } from '@/common/errors/app-error';
import type { SpeakingGradingJobError } from './speaking-grading-job';

export class SpeakingDispatchOwnershipLostError extends Error {}
export class SpeakingAudioAssetExpiredError extends Error {}

export function jobError(error: unknown): SpeakingGradingJobError {
  if (error instanceof AppError) {
    return {
      code: error.code,
      message: error.publicMessage ?? error.message,
      retryable: error.retryable,
    };
  }
  return {
    code: 'INTERNAL_ERROR',
    message: 'Speaking grading failed',
    retryable: false,
  };
}

/**
 * AIHUB refused the call for a reason that passes: the operation is suspended,
 * its circuit breaker is open, no AI Service slot freed in time, or this
 * process is overloaded. Only before the dispatch mark does it prove that
 * nothing was sent (ADR-0159).
 */
export function isPassingRefusal(error: unknown): boolean {
  return (
    error instanceof AppError &&
    (error.code === 'AI_SERVICE_UNAVAILABLE' ||
      error.code === 'CONCURRENCY_LIMIT' ||
      error.code === 'SERVICE_OVERLOADED')
  );
}

export function meteringOutcome(
  error: unknown,
): 'internal_error' | 'downstream_error' | 'client_error' {
  if (!(error instanceof AppError)) return 'internal_error' as const;
  return error.httpStatus >= 500
    ? ('downstream_error' as const)
    : ('client_error' as const);
}
