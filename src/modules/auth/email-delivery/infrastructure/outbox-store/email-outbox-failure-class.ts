import { AppError } from '@/common/errors/app-error';
import { postgresTimeoutKind } from '@/common/postgres/postgres-timeout-error';
import { isPostgresUnavailable } from '@/common/postgres/postgres-unavailable-error';

export function emailOutboxFailureClass(
  error: unknown,
): 'database_unavailable' | 'database_timeout' | 'database_error' | 'unknown' {
  if (isPostgresUnavailable(error)) return 'database_unavailable';
  if (postgresTimeoutKind(error) !== undefined) return 'database_timeout';
  if (error instanceof AppError && error.cause !== undefined) {
    return 'database_error';
  }
  return 'unknown';
}
