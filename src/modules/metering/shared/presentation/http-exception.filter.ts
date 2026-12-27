import {
  type ArgumentsHost,
  Catch,
  type ExceptionFilter,
  HttpException,
  Inject,
  Logger,
  Optional,
} from '@nestjs/common';
import type { FastifyReply, FastifyRequest } from 'fastify';

import { AppError } from '@/common/errors/app-error';
import type { ErrorCode } from '@/common/errors/error-code';
import {
  type ErrorEnvelope,
  createErrorEnvelope,
  createInternalErrorEnvelope,
} from '@/common/errors/error-envelope';
import {
  markRequestAdmission,
  requestDurationMs,
} from '@/common/http/hooks/request-timing.hook';
import { recordRequestFailure } from '@/common/http/request-failure.recorder';
import {
  UNEXPECTED_FAULT_CAPTURE,
  type UnexpectedFaultCapturePort,
  noopUnexpectedFaultCapture,
} from '@/common/observability/errors/unexpected-fault-capture.port';
import { postgresTimeoutKind } from '@/common/postgres/postgres-timeout-error';
import {
  databaseUnavailableError,
  isPostgresUnavailable,
} from '@/common/postgres/postgres-unavailable-error';
import { isRequestId } from '@/common/request-context/request-id';
import {
  RETIRED_PUBLIC_API_MAJOR_LOOKUP,
  type RetiredPublicApiMajor,
  retiredPublicApiMajor,
} from '@/modules/metering/public-api-usage/presentation/retired-public-api-major';
import { completeRequestMetering } from '@/modules/metering/usage-recording/application/metering-completion';
import { getMeteringEvidence } from '@/modules/metering/usage-recording/application/metering-evidence';
import {
  METERING_FINALIZER,
  type MeteringFinalizerPort,
} from '@/modules/metering/usage-recording/application/ports/metering-finalizer.port';
import { requestOutcome } from '@/modules/metering/usage-recording/application/request-outcome';

interface FrameworkError {
  readonly code: ErrorCode;
  readonly message: string;
}

/**
 * Framework-raised statuses mapped onto the public catalogue. Messages are
 * fixed here on purpose: Nest's own text can carry the route, the failing
 * property, or a driver message, and none of that belongs in a client response.
 */
const FRAMEWORK_ERRORS: ReadonlyMap<number, FrameworkError> = new Map([
  [400, { code: 'INVALID_REQUEST', message: 'Request failed validation' }],
  [404, { code: 'NOT_FOUND', message: 'Resource not found' }],
  // A method a route does not accept answers like an unknown path (ADR-0135).
  // The router already answers 404 for it, so nothing raises 405 today; the
  // entry keeps one that is raised later from becoming a different code. A
  // route that belongs to another environment has to look absent, and a 405
  // would show that it exists.
  [405, { code: 'NOT_FOUND', message: 'Resource not found' }],
  [413, { code: 'PAYLOAD_TOO_LARGE', message: 'Request body is too large' }],
  [415, { code: 'INVALID_REQUEST', message: 'Unsupported content type' }],
]);

function fromHttpException(status: number): FrameworkError {
  const mapped = FRAMEWORK_ERRORS.get(status);

  if (mapped !== undefined) {
    return mapped;
  }

  // An unmapped 4xx is still the caller's problem; anything else is ours.
  return status >= 400 && status < 500
    ? { code: 'INVALID_REQUEST', message: 'Request could not be processed' }
    : { code: 'INTERNAL_ERROR', message: 'Internal server error' };
}

@Catch()
export class HttpExceptionFilter implements ExceptionFilter {
  private readonly logger = new Logger(HttpExceptionFilter.name);

  private readonly retiredMajor: (
    method: string,
    url: string,
  ) => RetiredPublicApiMajor | undefined;

  constructor(
    @Inject(METERING_FINALIZER)
    private readonly metering: MeteringFinalizerPort,
    @Optional()
    @Inject(RETIRED_PUBLIC_API_MAJOR_LOOKUP)
    retiredMajor: (
      method: string,
      url: string,
    ) => RetiredPublicApiMajor | undefined = retiredPublicApiMajor,
    @Optional()
    @Inject(UNEXPECTED_FAULT_CAPTURE)
    private readonly faultCapture: UnexpectedFaultCapturePort = noopUnexpectedFaultCapture,
  ) {
    this.retiredMajor = retiredMajor;
  }

  async catch(exception: unknown, host: ArgumentsHost): Promise<void> {
    const http = host.switchToHttp();
    const request = http.getRequest<FastifyRequest>();
    const response = http.getResponse<FastifyReply>();
    const requestId = isRequestId(request.id) ? request.id : undefined;

    // A refusal has no controller dispatch boundary; preserve an earlier mark.
    markRequestAdmission(request.raw);

    const evidence = getMeteringEvidence(request);
    const postgresTimeout = postgresTimeoutKind(exception);
    // A seam that pre-wraps a driver failure as INTERNAL_ERROR hides the
    // outage from the client; its cause still names it (#373).
    const postgresUnavailable =
      (!(exception instanceof AppError) ||
        exception.code === 'INTERNAL_ERROR') &&
      isPostgresUnavailable(exception);
    this.captureUnexpectedFaultIfUnexpected(
      exception,
      request,
      requestId,
      evidence?.environment,
      postgresTimeout !== undefined,
      postgresUnavailable,
    );

    if (postgresTimeout !== undefined) {
      this.logger.error({
        event: 'postgres_timeout',
        timeout: postgresTimeout,
      });
      exception = databaseUnavailableError();
    } else if (postgresUnavailable) {
      this.logger.error({ event: 'postgres_unavailable' });
      exception = databaseUnavailableError();
    } else if (
      exception instanceof HttpException &&
      (exception.getStatus() === 404 || exception.getStatus() === 405)
    ) {
      const retired = this.retiredMajor(request.method, request.url);
      if (retired !== undefined) {
        exception = retired.error;
        if (retired.link !== undefined) response.header('Link', retired.link);
      }
    }

    const { status, envelope } = this.resolve(
      exception,
      requestId ?? 'unknown',
    );
    // Standard HTTP clients and retry libraries read the header, not the body.
    // It comes from the envelope's validated hint, so the two never disagree.
    const retryAfterMs = envelope.error.retry_after_ms;
    if (retryAfterMs !== undefined) {
      response.header('Retry-After', String(Math.ceil(retryAfterMs / 1_000)));
    }

    // Reported for the Request Completion Event, so a failure line carries the
    // same public error code the caller received rather than one derived from
    // the status after the fact.
    const localRefusal =
      exception instanceof AppError && exception.localRefusal === true;
    recordRequestFailure(request, envelope.error.code, { localRefusal });

    if (envelope.error.code === 'INVALID_REQUEST') {
      this.logger.warn({
        event: 'invalid_request',
        request_id: requestId,
        ...(exception instanceof AppError && exception.diagnostic !== undefined
          ? { diagnostic: exception.diagnostic }
          : {}),
      });
    } else if (
      envelope.error.code === 'IDENTITY_JWKS_SOURCE_UNAVAILABLE' &&
      exception instanceof AppError &&
      exception.diagnostic !== undefined
    ) {
      // The capacity refusal carries a bounded diagnostic (ADR-0255 section 8),
      // so an operator can tell it from a customer's broken JWKS endpoint.
      this.logger.warn({
        event: 'jwks_source_unavailable',
        request_id: requestId,
        diagnostic: exception.diagnostic,
      });
    } else if (
      exception instanceof AppError &&
      exception.diagnostic?.startsWith('content_proxy:') === true
    ) {
      this.logger.warn({
        event: 'content_proxy_failure',
        request_id: requestId,
        error_code: exception.code,
        diagnostic: exception.diagnostic.slice(0, 400),
      });
    }

    // A request whose id never validated cannot be identified, so there is
    // nothing to write a record against.
    if (requestId !== undefined) {
      await completeRequestMetering(evidence, this.metering, {
        requestId,
        outcome: requestOutcome(status, envelope.error.code, localRefusal),
        httpStatus: status,
        errorCode: envelope.error.code,
        totalMs: requestDurationMs(request.raw, response.elapsedTime),
      });
    }

    response.status(status).send(envelope);
  }

  private captureUnexpectedFaultIfUnexpected(
    exception: unknown,
    request: FastifyRequest,
    requestId: string | undefined,
    requestEnvironment: string | undefined,
    isPostgresTimeout: boolean,
    isPostgresUnavailable: boolean,
  ): void {
    // #465 captures what the caller sees as 500 INTERNAL_ERROR: an exception
    // this filter cannot classify, an AppError coded INTERNAL_ERROR, or a
    // framework HttpException answered 5xx. Classified AppErrors and 4xx
    // HttpExceptions are expected errors with their own metering record, and
    // Postgres outages remapped above keep their log events and alerts —
    // capturing either class would spend the quota on classified noise. A
    // non-Error throw carries no class or stack to record.
    if (
      !(exception instanceof Error) ||
      isPostgresTimeout ||
      isPostgresUnavailable
    ) {
      return;
    }
    const isUnexpected =
      exception instanceof AppError
        ? exception.code === 'INTERNAL_ERROR'
        : exception instanceof HttpException
          ? exception.getStatus() >= 500
          : true;
    if (!isUnexpected) {
      return;
    }
    const routeOptions = request.routeOptions as
      | { readonly url?: string | undefined }
      | undefined;
    this.faultCapture.captureUnexpectedFault({
      exception,
      requestId,
      routeTemplate: routeOptions?.url,
      requestEnvironment,
    });
  }

  private resolve(
    exception: unknown,
    requestId: string,
  ): { status: number; envelope: ErrorEnvelope } {
    if (exception instanceof AppError) {
      return {
        status: exception.httpStatus,
        envelope: exception.toEnvelope(requestId),
      };
    }

    if (exception instanceof HttpException) {
      const status = exception.getStatus();
      const { code, message } = fromHttpException(status);

      // The envelope code decides the status, so a 405 reads as the 404 its
      // code says (ADR-0135) rather than a 405 carrying a NOT_FOUND body.
      return {
        status:
          code === 'INTERNAL_ERROR' ? 500 : code === 'NOT_FOUND' ? 404 : status,
        envelope: createErrorEnvelope({
          code,
          message,
          requestId,
          retryable: false,
        }),
      };
    }

    return { status: 500, envelope: createInternalErrorEnvelope(requestId) };
  }
}
