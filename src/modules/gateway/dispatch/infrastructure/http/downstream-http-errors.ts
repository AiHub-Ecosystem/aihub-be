import {
  AppError,
  internalError,
  timeoutError,
} from '@/common/errors/app-error';
import { isRecord } from '@/common/is-record';

const definitelyNotDispatched = new WeakSet<object>();
const retryablePreSendConnectionFailures = new WeakSet<AppError>();

export function isDefinitelyNotDispatched(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    definitelyNotDispatched.has(error)
  );
}

export function isRetryablePreSendConnectionFailure(error: unknown): boolean {
  return (
    error instanceof AppError && retryablePreSendConnectionFailures.has(error)
  );
}

export function markNotDispatched<T extends object>(error: T): T {
  definitelyNotDispatched.add(error);
  return error;
}

function markRetryablePreSendConnectionFailure(error: AppError): AppError {
  definitelyNotDispatched.add(error);
  retryablePreSendConnectionFailures.add(error);
  return error;
}

export function configurationError(reason: string): AppError {
  return markNotDispatched(
    new AppError({
      code: 'INTERNAL_ERROR',
      message: 'Downstream HTTP client is not configured',
      retryable: false,
      cause: internalError(reason),
    }),
  );
}

export function transportError(
  error: unknown,
  signalAborted = false,
): AppError {
  const name = errorName(error);
  const code = errorCode(error);
  const preSendConnectionFailure =
    !signalAborted &&
    [
      'UND_ERR_CONNECT_TIMEOUT',
      'ECONNREFUSED',
      'ENOTFOUND',
      'EAI_AGAIN',
      'EHOSTUNREACH',
      'ENETUNREACH',
    ].includes(code);

  const timeout =
    signalAborted ||
    name === 'AbortError' ||
    name === 'TimeoutError' ||
    code === 'UND_ERR_HEADERS_TIMEOUT' ||
    code === 'UND_ERR_BODY_TIMEOUT' ||
    code === 'UND_ERR_CONNECT_TIMEOUT';
  const mapped = preSendConnectionFailure
    ? new AppError({
        code: 'AI_SERVICE_UNAVAILABLE',
        message: 'AI service is temporarily unavailable',
        retryable: true,
        cause: error,
      })
    : timeout
      ? timeoutError(error)
      : new AppError({
          code: 'AI_SERVICE_UNAVAILABLE',
          message: 'AI service is temporarily unavailable',
          retryable: true,
          cause: error,
        });

  return preSendConnectionFailure
    ? markRetryablePreSendConnectionFailure(mapped)
    : mapped;
}

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : '';
}

function errorCode(error: unknown): string {
  return isRecord(error) && 'code' in error ? String(error['code']) : '';
}

/**
 * Whether a transport failure was the provider's own timeout. A caller abort
 * also maps to `AI_SERVICE_TIMEOUT` for the breaker (#500), but only a real
 * deadline or undici timeout is a provider failure for the recovery ramp.
 */
export function isProviderTimeout(
  error: unknown,
  signal: AbortSignal,
): boolean {
  if (!(error instanceof AppError) || error.code !== 'AI_SERVICE_TIMEOUT') {
    return false;
  }
  const reason = signal.reason as { readonly name?: unknown } | undefined;
  if (reason?.name === 'TimeoutError') return true;
  const cause = error.cause;
  const name = cause instanceof Error ? cause.name : '';
  const code = isRecord(cause) && 'code' in cause ? String(cause['code']) : '';
  return (
    name === 'TimeoutError' ||
    code === 'UND_ERR_HEADERS_TIMEOUT' ||
    code === 'UND_ERR_BODY_TIMEOUT' ||
    code === 'UND_ERR_CONNECT_TIMEOUT'
  );
}

export function isTransportFailure(error: unknown): boolean {
  const name = errorName(error);
  const code = errorCode(error);
  return (
    name === 'AbortError' ||
    name === 'TimeoutError' ||
    code.startsWith('UND_ERR_') ||
    code === 'ECONNRESET' ||
    code === 'ECONNREFUSED' ||
    code === 'EPIPE' ||
    code === 'ETIMEDOUT'
  );
}
