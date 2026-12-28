import type { ErrorCode } from './error-code';
import {
  type ErrorEnvelope,
  createErrorEnvelope,
  createInternalErrorEnvelope,
} from './error-envelope';
import { type HttpStatus, httpStatusForErrorCode } from './error-registry';

export interface AppErrorOptions {
  readonly code: ErrorCode;
  readonly message: string;
  readonly publicMessage?: string;
  readonly retryable: boolean;
  readonly retryAfterMs?: number;
  readonly details?: Readonly<Record<string, unknown>>;
  readonly downstreamStatus?: number;
  readonly cause?: unknown;
  /**
   * What an operator needs to find the fault, written for the log and never
   * for the client: it is not part of the envelope. It may name fields and
   * kinds of mismatch and must never contain a value from a request or a
   * downstream response. Unlike `cause`, which can carry anything and is never
   * logged, this is vetted by whoever sets it.
   */
  readonly diagnostic?: string;
  readonly localRefusal?: boolean;
}

export class AppError extends Error {
  readonly code: ErrorCode;
  readonly httpStatus: HttpStatus;
  readonly publicMessage?: string;
  readonly retryable: boolean;
  readonly retryAfterMs?: number;
  readonly details?: Readonly<Record<string, unknown>>;
  readonly downstreamStatus?: number;
  readonly diagnostic?: string;
  readonly localRefusal?: boolean;

  constructor(options: AppErrorOptions) {
    super(
      options.message,
      options.cause === undefined ? undefined : { cause: options.cause },
    );
    this.name = 'AppError';
    this.code = options.code;
    this.httpStatus = httpStatusForErrorCode(options.code);
    if (options.publicMessage !== undefined) {
      this.publicMessage = options.publicMessage;
    }
    this.retryable = options.retryable;

    if (options.retryAfterMs !== undefined) {
      this.retryAfterMs = options.retryAfterMs;
    }

    if (options.downstreamStatus !== undefined) {
      this.downstreamStatus = options.downstreamStatus;
    }

    if (options.diagnostic !== undefined) {
      this.diagnostic = options.diagnostic;
    }

    if (options.localRefusal === true) {
      this.localRefusal = true;
    }

    if (options.details !== undefined) {
      this.details = options.details;
    }
  }

  toEnvelope(requestId: string): ErrorEnvelope {
    return createErrorEnvelope({
      code: this.code,
      message:
        this.code === 'INTERNAL_ERROR'
          ? (this.publicMessage ?? 'Internal server error')
          : (this.publicMessage ?? this.message),
      requestId,
      retryable: this.retryable,
      ...(this.retryAfterMs === undefined
        ? {}
        : { retryAfterMs: this.retryAfterMs }),
      ...(this.details === undefined ? {} : { details: this.details }),
    });
  }

  static toEnvelope(error: unknown, requestId: string): ErrorEnvelope {
    if (error instanceof AppError) {
      return error.toEnvelope(requestId);
    }

    return createInternalErrorEnvelope(requestId);
  }
}

export function internalError(
  message: string,
  options?: ErrorOptions,
): AppError {
  return new AppError({
    code: 'INTERNAL_ERROR',
    message,
    publicMessage: 'Internal server error',
    retryable: false,
    ...(options?.cause === undefined ? {} : { cause: options.cause }),
  });
}

/** A downstream AI service request exceeded its deadline (ADR for graded
 * requests). One owner for the timeout error policy; the Gateway timeout
 * mapping and dispatch deadline policy stay separate (issue #1408). */
export function timeoutError(cause?: unknown): AppError {
  return new AppError({
    code: 'AI_SERVICE_TIMEOUT',
    message: 'AI service request timed out',
    retryable: true,
    ...(cause === undefined ? {} : { cause }),
  });
}
