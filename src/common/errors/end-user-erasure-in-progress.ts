import { AppError } from './app-error';

/**
 * The refusal for a subject whose erasure workflow has not finished (#2259
 * D2). A client cannot retry its way past it; the workflow releases it.
 */
export function endUserErasureInProgress(): AppError {
  return new AppError({
    code: 'END_USER_ERASURE_IN_PROGRESS',
    message: 'End-user data is being erased for this subject',
    retryable: false,
  });
}
