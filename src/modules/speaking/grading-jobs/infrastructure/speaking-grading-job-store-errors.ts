import { AppError } from '@/common/errors/app-error';
import { databaseUnavailableError } from '@/common/postgres/postgres-unavailable-error';

export function throwStoreUnavailable(error: unknown): never {
  if (error instanceof AppError) throw error;
  throw databaseUnavailableError(
    error,
    'Speaking grading job store is unavailable',
  );
}
