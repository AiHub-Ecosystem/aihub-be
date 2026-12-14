import type { ErrorCode } from '@/common/errors/error-code';
import type { MeteringOutcome } from '@/modules/metering/usage-recording/application/ports/metering-finalizer.port';

/**
 * How a request ended, in the one vocabulary the Metering record and the
 * Request Completion Event share. Both derive it here from the status and the
 * public error code the caller received, so a request cannot be recorded as
 * one outcome and logged as another.
 *
 * Every downstream failure AIHUB raises carries an `AI_SERVICE_*` code. Local
 * admission refusals carry the same public code but set `localRefusal`, so
 * they stay out of provider-failure accounting.
 */
export function requestOutcome(
  statusCode: number,
  errorCode: ErrorCode | undefined,
  localRefusal = false,
): MeteringOutcome {
  if (localRefusal) return 'client_error';
  if (errorCode !== undefined && errorCode.startsWith('AI_SERVICE_')) {
    return 'downstream_error';
  }
  if (statusCode < 400) {
    return 'success';
  }
  return statusCode >= 500 ? 'internal_error' : 'client_error';
}
