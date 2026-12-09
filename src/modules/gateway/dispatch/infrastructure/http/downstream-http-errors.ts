import {
  AppError,
  internalError,
  timeoutError,
} from '@/common/errors/app-error';
import { isRecord } from '@/common/is-record';

const definitelyNotDispatched = new WeakSet<AppError>();
const retryablePreSendConnectionFailures = new WeakSet<AppError>();

export function isDefinitelyNotDispatched(error: unknown): boolean {
  return error instanceof AppError && definitelyNotDispatched.has(error);
}

export function isRetryablePreSendConnectionFailure(error: unknown): boolean {
  return (
    error instanceof AppError && retryablePreSendConnectionFailures.has(error)
  );
}

export function markNotDispatched(error: AppError): AppError {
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
