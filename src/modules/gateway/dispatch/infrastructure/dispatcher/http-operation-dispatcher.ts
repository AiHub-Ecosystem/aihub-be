import { AIHUB_ENVIRONMENT } from '@/common/request-context/aihub-environment';
import { Logger } from '@nestjs/common';

import { OPERATION_CATALOG } from '@/catalog/operations/operation-catalog';
import type {
  OperationAdapterOutputFor,
  OperationContractMap,
  OperationContractShape,
} from '@/catalog/operations/operation-contract';
import type { OperationId } from '@/catalog/operations/operation-id';
import { AppError, internalError } from '@/common/errors/app-error';
import { isDownstreamCredentialRejection } from '@/common/errors/downstream-fault';
import { isRecord } from '@/common/is-record';
import { recordDownstreamCredentialRejection } from '@/common/observability/metrics/metrics';
import type { RequestContext } from '@/common/request-context/request-context';
import type { DownstreamAdapter } from '@/downstream/downstream-adapter';
import type { InternalAIServiceResponse } from '@/downstream/downstream.types';
import type { DispatchResult } from '@/modules/gateway/dispatch/application/dispatcher/operation-dispatcher.port';
import type { InternalTokenIssuerPort } from '@/modules/gateway/dispatch/application/internal-token-issuer.port';
import type {
  OperationTransportPort,
  PreparedDispatch,
} from '@/modules/gateway/dispatch/application/operation-transport.port';
import { BREAKER_OPEN_REFUSAL_DIAGNOSTIC } from '@/modules/gateway/dispatch/application/policy/local-admission-refusal';
import type { WritingPracticeRoutingPort } from '@/modules/gateway/dispatch/application/writing-practice-routing.port';
import {
  type DownstreamHttpClient,
  type DownstreamTarget,
  isDefinitelyNotDispatched,
  isRetryablePreSendConnectionFailure as isRetryablePreSendConnectionError,
  markNotDispatched,
} from '@/modules/gateway/dispatch/infrastructure/http/downstream-http.client';
import { DownstreamCircuitBreakers } from '@/modules/gateway/dispatch/infrastructure/protection/downstream-circuit-breakers';
import { extractDownstreamTelemetry } from '@/modules/metering/public/telemetry';
import {
  type DownstreamFailure,
  contractViolationReason,
  downstreamFailureMessage,
  downstreamResponseError,
  loggedDownstreamErrorCode,
  unconfiguredOperation,
} from './downstream-error-translation';

export { MAX_RETRY_AFTER_MS } from './downstream-error-translation';
/** The log context the dispatcher has always logged under. */
export const DISPATCHER_LOG_CONTEXT = 'HttpOperationDispatcher';

/**
 * Transport only: adapter lookup, the Writing Dev preview credential, the HTTP call,
 * the status mapping, and the `downstream_failed` log line. Admission, attempt
 * evidence, and the deadline belong to `GuardedOperationDispatcher`.
 */
export class HttpOperationTransport<
  M extends OperationContractShape = OperationContractMap,
> implements OperationTransportPort<M>
{
  // `unknown` on both sides is the one place a dispatch table for a
  // heterogeneous set of adapters has to erase the per-operation types the
  // public `OperationDispatcherPort` generic keeps precise. It is populated
  // solely from the constructor's own `adapters` array, so a lookup by
  // `operation` always returns the one adapter whose real input/output types
  // match that same literal — safe by construction, not by an unchecked
  // cast bypassing a boundary.
  private readonly adapters: ReadonlyMap<
    string,
    DownstreamAdapter<unknown, unknown>
  >;
  private readonly logger = new Logger(DISPATCHER_LOG_CONTEXT);

  constructor(
    private readonly httpClient: DownstreamHttpClient,
    adapters: readonly DownstreamAdapter<unknown, unknown>[],
    private readonly circuitBreakers: DownstreamCircuitBreakers,
    private readonly now: () => Date = () => new Date(),
    private readonly writingPractice?: {
      readonly organizationIds: ReadonlySet<string>;
      readonly previewTokenIssuer?: InternalTokenIssuerPort;
      readonly routing: WritingPracticeRoutingPort;
    },
  ) {
    const registry = new Map(
      adapters.map((adapter) => [adapter.operation, adapter]),
    );
    if (registry.size !== adapters.length) {
      throw internalError('Duplicate downstream adapter registration');
    }
    this.adapters = registry;
  }

  isUndelivered(error: unknown): boolean {
    return isDefinitelyNotDispatched(error);
  }

  isRetryablePreSendConnectionFailure(error: unknown): boolean {
    return isRetryablePreSendConnectionError(error);
  }

  async prepare<O extends keyof M>(
    operation: O,
    input: M[O]['input'],
    context: RequestContext,
  ): Promise<PreparedDispatch<O, M>> {
    const adapter = this.adapters.get(String(operation));
    if (adapter === undefined) {
      throw unconfiguredOperation(String(operation));
    }
    // Token minting and circuit breaking are keyed by production catalog
    // operation ids; extended contract maps exist only in tests, whose
    // issuers and breakers see the same string under that key.
    const operationId = String(operation) as OperationId;

    const builtRequest = adapter.buildRequest(input, context);
    const definition = Object.hasOwn(OPERATION_CATALOG, operationId)
      ? OPERATION_CATALOG[operationId]
      : undefined;
    const downstreamRequest =
      builtRequest.method === 'GET' &&
      (definition === undefined || 'pathParamsSchema' in definition)
        ? {
            ...builtRequest,
            path: resolvePathParameters(builtRequest.path, input),
          }
        : builtRequest;
    const sandboxPractice =
      operation === 'writing.v2.practice-sessions.micro-exercises.create' &&
      context.environment === AIHUB_ENVIRONMENT.sandbox;

    // An operation whose adapter is registered before its catalog entry reads
    // with the client's default limit, so no response is ever read unbounded.
    const responseLimit = Object.hasOwn(OPERATION_CATALOG, operationId)
      ? OPERATION_CATALOG[operationId].maxResponseBytes
      : undefined;

    let useDev: boolean | undefined;
    return {
      send: async (call) => {
        let startedAt = performance.now();
        let attemptStartedAt: number | undefined;
        let succeeded = false;
        let response: InternalAIServiceResponse<unknown> | undefined;
        let responseStatus: number | undefined;
        let devAttempt: string | undefined;
        let downstream: DownstreamTarget = adapter.downstream;
        // ADR-0289: AI Writing authenticates AIHUB by its identity headers
        // from a trusted address, so only the Writing Dev preview carries a
        // bearer credential.
        let authorization: string | undefined;
        const requestState = { started: false };
        const beforeSend = call.onBeforeSend;
        try {
          if (sandboxPractice) {
            useDev ??= await this.resolveWritingUpstream(
              downstreamRequest.body,
              context,
            );
            if (useDev) {
              const issuer = this.writingPractice?.previewTokenIssuer;
              authorization =
                issuer === undefined
                  ? undefined
                  : `Bearer ${await issuer.mint(context, operationId)}`;
              downstream = 'ai-writing-practice-preview';
              await call.onAttemptAdmitted?.();
              devAttempt = await this.admitWritingDevAttempt();
              if (authorization === undefined) {
                throw new AppError({
                  code: 'AI_SERVICE_UNAVAILABLE',
                  message: 'Writing Dev is temporarily unavailable',
                  retryable: true,
                });
              }
            }
          }
          response = await this.circuitBreakers.execute(
            operationId,
            async () => {
              if (useDev !== true) await call.onAttemptAdmitted?.();
              const deadlineMs = sandboxPractice
                ? Math.max(
                    1,
                    Math.floor(
                      call.deadlineMs - (performance.now() - startedAt),
                    ),
                  )
                : call.deadlineMs;
              if (sandboxPractice) startedAt = performance.now();
              requestState.started = true;
              if (
                call.onAiServiceAttemptSettled !== undefined &&
                !call.signal.aborted
              ) {
                attemptStartedAt = performance.now();
              }
              const received = await this.httpClient.request(
                downstreamRequest,
                {
                  ...(authorization === undefined ? {} : { authorization }),
                  downstream,
                  requestId: context.requestId,
                  deadlineMs,
                  ...(context.organizationId === undefined
                    ? {}
                    : { organizationId: context.organizationId }),
                  ...(context.environment === undefined
                    ? {}
                    : { environment: context.environment }),
                  ...(responseLimit === undefined
                    ? {}
                    : { maxResponseBytes: responseLimit }),
                  ...(adapter.parseError === undefined
                    ? {}
                    : { parseError: adapter.parseError.bind(adapter) }),
                  signal: call.signal,
                  ...(beforeSend === undefined
                    ? {}
                    : {
                        onBeforeSend: async () => {
                          try {
                            await beforeSend();
                          } catch (error) {
                            attemptStartedAt = undefined;
                            throw error;
                          }
                        },
                      }),
                  onResponseReceived: (statusCode) => {
                    responseStatus = statusCode;
                    call.onResponseReceived(statusCode);
                  },
                },
              );
              const responseError = downstreamResponseError(
                adapter,
                received,
                this.now(),
              );
              if (responseError !== undefined) throw responseError;
              return received;
            },
            downstream,
          );
          // The client reports a response through the callback; repeating it
          // here means a returned response is never classified as unknown.
          call.onResponseReceived(response.status);

          const telemetry = extractDownstreamTelemetry(response.body);
          // The dispatch table erases per-operation types here. A retained
          // response may still need its application snapshot hook to finish
          // `data` before the graded request returns it.
          const data = adapter.parseResponse(response, input);
          succeeded = true;
          return {
            operation,
            data,
            downstreamMs: Math.round(performance.now() - startedAt),
            ...(telemetry?.usage === undefined
              ? {}
              : { usage: telemetry.usage }),
            ...(telemetry?.models === undefined
              ? {}
              : { models: telemetry.models }),
            ...(telemetry?.aiProcessingMs === undefined
              ? {}
              : { aiProcessingMs: telemetry.aiProcessingMs }),
          } as DispatchResult<OperationAdapterOutputFor<O, M>>;
        } catch (error) {
          if (
            responseStatus === undefined &&
            this.isUndelivered(error) &&
            !this.isRetryablePreSendConnectionFailure(error)
          ) {
            attemptStartedAt = undefined;
          }
          this.logDownstreamFailure(error, {
            requestId: context.requestId,
            operation: operationId,
            downstream,
            path: downstreamRequest.path,
            status: response?.status ?? responseStatus ?? null,
            elapsedMs: performance.now() - startedAt,
          });
          throw sandboxPractice &&
            !requestState.started &&
            error instanceof AppError
            ? markNotDispatched(error)
            : error;
        } finally {
          if (attemptStartedAt !== undefined) {
            try {
              call.onAiServiceAttemptSettled?.({
                operation: operationId,
                outcome: succeeded ? 'success' : 'downstream_error',
                downstreamMs: performance.now() - attemptStartedAt,
              });
            } catch {
              // An observer failure cannot replace the dispatch result.
            }
          }
          if (devAttempt !== undefined) {
            try {
              await this.writingPractice?.routing.finishDevAttempt(devAttempt);
            } catch {
              this.logger.warn({ event: 'writing_dev_attempt_not_settled' });
            }
          }
        }
      },
    };
  }

  private async resolveWritingUpstream(
    body: unknown,
    context: RequestContext,
  ): Promise<boolean> {
    const { organizationId, userId } = context;
    const sessionKey = isRecord(body) ? body['session_id'] : undefined;
    if (
      this.writingPractice === undefined ||
      typeof sessionKey !== 'string' ||
      organizationId === undefined ||
      userId === undefined
    ) {
      throw internalError('Writing practice session routing is not configured');
    }
    const eligibleForDev =
      this.writingPractice.organizationIds.has(organizationId);
    return this.writingPractice.routing.resolve(
      { sessionKey, organizationId, endUserId: userId },
      (paused) => eligibleForDev && !paused,
    );
  }

  private async admitWritingDevAttempt(): Promise<string> {
    const routing = this.writingPractice?.routing;
    if (routing === undefined)
      throw internalError('Writing practice session routing is not configured');
    const attempt = await routing.admitDevAttempt();
    if (attempt === null) {
      throw new AppError({
        code: 'WRITING_SESSION_RESTART_REQUIRED',
        message:
          'Writing Dev is paused. Start a new session with a new session UUID and Idempotency-Key.',
        retryable: false,
      });
    }
    return attempt;
  }

  private logDownstreamFailure(
    error: unknown,
    failure: DownstreamFailure,
  ): void {
    const errorCode = loggedDownstreamErrorCode(error);
    if (errorCode === undefined) {
      return;
    }
    const breakerOpen =
      error instanceof AppError &&
      error.diagnostic === BREAKER_OPEN_REFUSAL_DIAGNOSTIC;
    const reason = breakerOpen
      ? error.diagnostic
      : contractViolationReason(error);
    const credentialRejected =
      failure.status !== null &&
      isDownstreamCredentialRejection(failure.status);
    if (credentialRejected) {
      recordDownstreamCredentialRejection(
        failure.operation,
        failure.downstream,
      );
    }

    this.logger.error({
      event: credentialRejected
        ? 'downstream_credential_rejected'
        : 'downstream_failed',
      request_id: failure.requestId,
      operation: failure.operation,
      ai_service: failure.downstream,
      private_endpoint: failure.path,
      downstream_status: failure.status,
      downstream_error_code: null,
      downstream_message: null,
      downstream_ms: Math.max(0, Math.round(failure.elapsedMs)),
      error_code: errorCode,
      message: credentialRejected
        ? `downstream status ${failure.status}`
        : breakerOpen
          ? 'circuit breaker open; request not dispatched'
          : downstreamFailureMessage(errorCode, failure.status),
      ...(reason === undefined ? {} : { reason }),
    });
  }
}

export function resolvePathParameters(path: string, input: unknown): string {
  const values = isRecord(input) ? input : {};
  return path.replace(/\{([^}]+)\}/g, (_match, name: string) => {
    if (typeof values[name] !== 'string') {
      throw new AppError({
        code: 'INTERNAL_ERROR',
        message: 'Operation path parameters are not configured',
        retryable: false,
      });
    }
    return encodeURIComponent(values[name]);
  });
}
