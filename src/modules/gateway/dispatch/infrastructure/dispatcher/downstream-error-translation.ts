import type { OperationId } from '@/catalog/operations/operation-id';
import { AppError, internalError } from '@/common/errors/app-error';
import { isDownstreamCredentialRejection } from '@/common/errors/downstream-fault';
import type { ErrorCode } from '@/common/errors/error-code';
import { parseRetryAfter } from '@/common/http/retry-after';
import type { DownstreamAdapter } from '@/downstream/downstream-adapter';
import type { InternalAIServiceResponse } from '@/downstream/downstream.types';
import type { DownstreamTarget } from '@/modules/gateway/dispatch/infrastructure/http/downstream-http.client';

export function mapDownstreamStatus(
  status: number,
  retryAfterMs?: number,
): AppError {
  if (status === 429) {
    return new AppError({
      code: 'AI_SERVICE_THROTTLED',
      message: 'AI service is temporarily throttled',
      retryable: true,
      ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
    });
  }

  // The customer sees the answer a connection failure gives; the log and the
  // credential counter say why (#845).
  if (isDownstreamCredentialRejection(status)) {
    return new AppError({
      code: 'AI_SERVICE_UNAVAILABLE',
      message: 'AI service is temporarily unavailable',
      retryable: true,
      downstreamStatus: status,
      cause: internalError(`downstream status ${status}`),
    });
  }

  return new AppError({
    code: 'AI_SERVICE_ERROR',
    message: 'AI service returned an error',
    // 408 and 425 ask the sender to repeat the request (RFC 9110 §15.5.9).
    retryable: status >= 500 || status === 408 || status === 425,
    downstreamStatus: status,
    ...(status === 503 && retryAfterMs !== undefined ? { retryAfterMs } : {}),
    cause: internalError(`downstream status ${status}`),
  });
}

export function unconfiguredOperation(operation: string): AppError {
  return new AppError({
    code: 'INTERNAL_ERROR',
    message: 'Operation is not configured',
    retryable: false,
    cause: internalError(`no adapter registered for ${operation}`),
  });
}

export type LoggedDownstreamErrorCode = Extract<
  ErrorCode,
  | 'AI_SERVICE_THROTTLED'
  | 'AI_SERVICE_TIMEOUT'
  | 'AI_SERVICE_UNAVAILABLE'
  | 'AI_SERVICE_ERROR'
  | 'AI_SERVICE_CONTRACT_VIOLATION'
>;

export function loggedDownstreamErrorCode(
  error: unknown,
): LoggedDownstreamErrorCode | undefined {
  if (!(error instanceof AppError)) {
    return undefined;
  }

  // oxlint-disable-next-line typescript/switch-exhaustiveness-check -- only the loggable downstream codes are listed; every other code returns undefined
  switch (error.code) {
    case 'AI_SERVICE_THROTTLED':
    case 'AI_SERVICE_TIMEOUT':
    case 'AI_SERVICE_UNAVAILABLE':
    case 'AI_SERVICE_ERROR':
    case 'AI_SERVICE_CONTRACT_VIOLATION':
      return error.code;
    default:
      return undefined;
  }
}

const MAX_LOGGED_REASON_LENGTH = 400;

/**
 * Only a diagnostic an adapter vetted for the log, never the error's `cause`,
 * which can carry anything. Capped so no adapter can flood a log line.
 */
export function contractViolationReason(error: unknown): string | undefined {
  if (
    !(error instanceof AppError) ||
    error.code !== 'AI_SERVICE_CONTRACT_VIOLATION' ||
    error.diagnostic === undefined
  ) {
    return undefined;
  }
  return error.diagnostic.slice(0, MAX_LOGGED_REASON_LENGTH);
}

export function downstreamFailureMessage(
  code: LoggedDownstreamErrorCode,
  status: number | null,
): string {
  switch (code) {
    case 'AI_SERVICE_ERROR':
    case 'AI_SERVICE_THROTTLED':
      return `downstream status ${status}`;
    case 'AI_SERVICE_TIMEOUT':
      return 'downstream timed out';
    case 'AI_SERVICE_UNAVAILABLE':
      return 'downstream unreachable';
    case 'AI_SERVICE_CONTRACT_VIOLATION':
      return 'downstream response failed contract validation';
  }
}

/** Above this, a browser's 32-bit `setTimeout` wraps to 1 ms. */
export const MAX_RETRY_AFTER_MS = 2_147_483_647;

export function boundedRetryAfterMs(
  header: string | undefined,
  now: Date,
): number | undefined {
  const delay = parseRetryAfter(header, now);
  return delay === undefined ? undefined : Math.min(delay, MAX_RETRY_AFTER_MS);
}

export interface DownstreamFailure {
  readonly requestId: string;
  readonly operation: OperationId;
  readonly downstream: DownstreamTarget;
  readonly path: string;
  readonly status: number | null;
  readonly elapsedMs: number;
}

export function downstreamResponseError(
  adapter: DownstreamAdapter<unknown, unknown>,
  response: InternalAIServiceResponse<unknown>,
  now: Date,
): AppError | undefined {
  if (response.status >= 200 && response.status < 300) return undefined;
  const hint = adapter.parseError?.(response.status, response.body);
  const retryDelay =
    response.status === 503 ||
    response.status === 429 ||
    (response.status === 409 && hint?.code === 'WRITING_GENERATION_IN_PROGRESS')
      ? boundedRetryAfterMs(response.headers['retry-after'], now)
      : undefined;
  return hint === undefined
    ? mapDownstreamStatus(response.status, retryDelay)
    : new AppError({
        code: hint.code,
        message: hint.message,
        retryable: hint.retryable,
        downstreamStatus: response.status,
        ...(retryDelay !== undefined ? { retryAfterMs: retryDelay } : {}),
      });
}
