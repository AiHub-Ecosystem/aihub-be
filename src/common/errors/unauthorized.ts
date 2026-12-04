import { AppError } from './app-error';

export function unauthorized(message = 'Authentication required'): AppError {
  return new AppError({ code: 'UNAUTHORIZED', message, retryable: false });
}
