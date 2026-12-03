import type { TrialDispatchAuthorization } from '@/modules/gateway/application/sandbox-dispatch-budget.port';

import { OPERATION_CATALOG } from '@/catalog/operation-catalog';
import type { OperationId } from '@/catalog/operation-id';
import { AppError, internalError } from '@/common/errors/app-error';
import {
  databaseUnavailableError,
  isPostgresUnavailable,
} from '@/common/postgres/postgres-unavailable-error';
import type { RequestContext } from '@/common/request-context/request-context';
import type {
  OperationEnvironment,
  OperationSuspensionPort,
  OperationSuspensionRefusalRecorder,
} from '@/modules/gateway/application/operation-suspension.port';
import { requireOperationEnabled } from '@/modules/gateway/application/require-operation-enabled';
import type {
  SandboxAdmission,
  SandboxReservation,
} from '@/modules/gateway/application/sandbox-admission';
import type {
  DispatchAttemptOutcome,
  DispatchAttemptRecordPort,
} from '@/modules/metering/public/dispatch-attempts';
import type { DispatchAttemptPolicy } from './dispatch-attempt-policy';
import { requireTimeLeft } from './dispatch-deadline';
import type { DispatchObserverPort } from './dispatch-observer.port';
import type {
  DispatchResult,
  ObserveAiServiceAttempt,
  OperationDispatcherPort,
  RequestFor,
  ResponseFor,
} from './operation-dispatcher.port';
import type {
  OperationTransportPort,
  PreparedDispatch,
} from './operation-transport.port';

/**
 * One dispatch and what it has observed so far: the evidence its outcome is
 * read from.
 */
interface DispatchRun<O extends OperationId = OperationId> {
  readonly operation: O;
  readonly context: RequestContext;
  readonly reservation: SandboxReservation;
  readonly onAiServiceAttemptSettled: ObserveAiServiceAttempt | undefined;
  callStarted: boolean;
  callInFlight: boolean;
  responseStatus: number | undefined;
  hasReceivedResponse: boolean;
  deadlineAbortedCall: boolean;
}

/** The time the one downstream call may take, and how to cancel it. */
interface CallWindow {
  readonly signal: AbortSignal;
  readonly deadlineMs: number;
}

function dispatchEvidenceUnavailable(cause: unknown): AppError {
  // The attempt record is the first Postgres write on every graded request;
  // an outage answers the shared retryable 503 (#373, ADR-0118).
  if (isPostgresUnavailable(cause)) {
    return databaseUnavailableError(cause);
  }
  return new AppError({
    code: 'INTERNAL_ERROR',
    message: 'Internal server error',
    retryable: false,
    cause,
  });
}

function isErrorStatus(status: number | undefined): boolean {
  return status !== undefined && (status < 200 || status >= 300);
}

function classifyAttemptOutcome(
  responseStatus: number | undefined,
  notDispatched: boolean,
): DispatchAttemptOutcome {
  if (responseStatus !== undefined) {
    return 'response_received';
  }
  return notDispatched ? 'not_dispatched' : 'outcome_unknown';
}

/**
 * The dispatch policy around a transport: Sandbox admission, the attempt
 * record, the deadline, and the outcome classification. Everything that needs
 * a network lives behind `OperationTransportPort`.
 */
export class GuardedOperationDispatcher implements OperationDispatcherPort {
  constructor(
    private readonly transport: OperationTransportPort,
    private readonly attempts: DispatchAttemptRecordPort,
    private readonly sandbox: SandboxAdmission,
    private readonly observer: DispatchObserverPort,
    private readonly warn: (event: string) => void,
    private readonly attemptsPolicy: DispatchAttemptPolicy,
    private readonly authorizeTrial: TrialDispatchAuthorization | undefined,
    private readonly operationSuspension: OperationSuspensionPort,
    private readonly recordSuspensionRefusal: OperationSuspensionRefusalRecorder,
  ) {}

  async dispatch<O extends OperationId>(
    operation: O,
    input: RequestFor<O>,
    context: RequestContext,
    onAiServiceAttemptSettled?: ObserveAiServiceAttempt,
  ): Promise<DispatchResult<ResponseFor<O>>> {
    const prepared = await this.transport.prepare(operation, input, context);
    const reservation = await this.sandbox.admit(context);

    const run: DispatchRun<O> = {
      operation,
      context,
      reservation,
      onAiServiceAttemptSettled,
      callStarted: false,
      callInFlight: false,
      responseStatus: undefined,
      hasReceivedResponse: false,
      deadlineAbortedCall: false,
    };
    try {
      return await this.attempt(prepared, run);
    } catch (error) {
      await this.settle(error, run);
      throw error;
    }
  }

  private async attempt<O extends OperationId>(
    prepared: PreparedDispatch<O>,
    run: DispatchRun<O>,
  ): Promise<DispatchResult<ResponseFor<O>>> {
    const { context, operation } = run;
    requireTimeLeft(context);
    const organizationId = context.organizationId;
    if (organizationId === undefined) {
      throw dispatchEvidenceUnavailable(
        internalError('organization context is required'),
      );
    }
    const remainingMs = requireTimeLeft(context);
    const signal = AbortSignal.any([
      context.signal,
      AbortSignal.timeout(remainingMs),
    ]);
    this.observer.deadlineMsRemaining(operation, remainingMs);

    return this.call(prepared, run, {
      signal,
      deadlineMs: remainingMs,
    });
  }

  private async call<O extends OperationId>(
    prepared: PreparedDispatch<O>,
    run: DispatchRun<O>,
    window: CallWindow,
  ): Promise<DispatchResult<ResponseFor<O>>> {
    const { signal } = window;
    const organizationId = run.context.organizationId;
    if (organizationId === undefined) {
      throw dispatchEvidenceUnavailable(
        internalError('organization context is required'),
      );
    }
    const noteDeadlineAbort = (): void => {
      const reason = signal.reason as { readonly name?: unknown } | undefined;
      if (
        run.callInFlight &&
        !isErrorStatus(run.responseStatus) &&
        reason?.name === 'TimeoutError'
      ) {
        run.deadlineAbortedCall = true;
      }
    };
    signal.addEventListener('abort', noteDeadlineAbort, { once: true });
    try {
      return await this.attemptsPolicy.execute(
        run.operation,
        run.context.requestId,
        {
          ...window,
          ...(run.onAiServiceAttemptSettled === undefined
            ? {}
            : { onAiServiceAttemptSettled: run.onAiServiceAttemptSettled }),
          onResponseReceived: (statusCode) => {
            run.responseStatus = statusCode;
            run.hasReceivedResponse = true;
          },
        },
        async (next) => {
          run.callInFlight = false;
          run.responseStatus = undefined;
          let deadlineMs = next.deadlineMs;
          let attemptId: string | undefined;
          let callStarted = false;
          let responseStatus: number | undefined;
          try {
            attemptId = await this.attempts.beginAttempt({
              requestId: run.context.requestId,
              organizationId,
              operation: run.operation,
              environment:
                run.context.environment === 'sandbox'
                  ? 'sandbox'
                  : 'production',
              operationTimeoutMs: run.context.operationTimeoutMs,
            });
          } catch (error) {
            throw dispatchEvidenceUnavailable(error);
          }
          try {
            const authorization = this.authorizeTrial?.(run.context);
            if (authorization) {
              await authorization;
              deadlineMs = Math.min(deadlineMs, requireTimeLeft(run.context));
            }
            deadlineMs = Math.min(deadlineMs, requireTimeLeft(run.context));
            if (OPERATION_CATALOG[run.operation]?.meteringMode === 'model') {
              const environment: OperationEnvironment =
                run.context.environment === 'sandbox'
                  ? 'sandbox'
                  : 'production';
              await requireOperationEnabled(
                this.operationSuspension,
                run.operation,
                environment,
                this.recordSuspensionRefusal,
              );
            }
            if (run.context.onBeforeDownstreamSend !== undefined) {
              await run.context.onBeforeDownstreamSend();
            }
            run.callStarted = true;
            run.callInFlight = true;
            callStarted = true;
            const result = await prepared.send({
              ...next,
              deadlineMs,
              onResponseReceived: (statusCode) => {
                responseStatus = statusCode;
                run.responseStatus = statusCode;
                run.hasReceivedResponse = true;
                next.onResponseReceived?.(statusCode);
              },
            });
            run.hasReceivedResponse = true;
            if (attemptId !== undefined) {
              await this.record(run, attemptId, 'response_received');
            }
            return result;
          } catch (error) {
            if (
              responseStatus === undefined &&
              this.transport.isUndelivered(error) &&
              !run.hasReceivedResponse
            ) {
              callStarted = false;
              run.callStarted = false;
              run.callInFlight = false;
            }
            if (attemptId !== undefined) {
              await this.record(
                run,
                attemptId,
                classifyAttemptOutcome(
                  responseStatus,
                  !callStarted || this.transport.isUndelivered(error),
                ),
              );
            }
            throw error;
          } finally {
            run.callInFlight = false;
          }
        },
      );
    } finally {
      run.callInFlight = false;
      signal.removeEventListener('abort', noteDeadlineAbort);
    }
  }

  private async settle(error: unknown, run: DispatchRun): Promise<void> {
    if (run.deadlineAbortedCall) {
      this.observer.cancelledByDeadline(run.operation);
    }
    const notDispatched =
      !run.callStarted ||
      (!run.hasReceivedResponse &&
        run.responseStatus === undefined &&
        this.transport.isUndelivered(error));
    if (notDispatched) {
      await run.reservation.release();
    }
  }

  private async record(
    run: DispatchRun,
    attemptId: string,
    outcome: DispatchAttemptOutcome,
  ): Promise<void> {
    const organizationId = run.context.organizationId;
    if (organizationId === undefined) return;
    try {
      await this.attempts.recordOutcome(organizationId, attemptId, outcome);
    } catch {
      this.warn('dispatch_attempt_outcome_not_recorded');
    }
  }
}
