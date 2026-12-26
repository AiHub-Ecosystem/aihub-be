import { internalError } from '@/common/errors/app-error';

/** Parses the required `--restore-point` option into a canonical ISO string. */
export function restorePoint(value: string | undefined): string {
  const parsed = value === undefined ? Number.NaN : Date.parse(value);
  if (!Number.isFinite(parsed)) {
    throw internalError('--restore-point must be an ISO-8601 timestamp');
  }
  return new Date(parsed).toISOString();
}
