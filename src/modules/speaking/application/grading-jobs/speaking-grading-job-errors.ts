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

export function meteringOutcome(
  error: unknown,
): 'internal_error' | 'downstream_error' | 'client_error' {
  if (!(error instanceof AppError)) return 'internal_error' as const;
  return error.httpStatus >= 500
    ? ('downstream_error' as const)
    : ('client_error' as const);
}
