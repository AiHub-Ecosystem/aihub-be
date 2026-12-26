import { AIHUB_ENVIRONMENT } from '@/common/request-context/aihub-environment';
import type { TrialDispatchAuthorization } from '@/modules/gateway/admission/application/sandbox-dispatch-budget.port';

import type {
  OperationContractMap,
  OperationContractShape,
} from '@/catalog/operations/operation-contract';
import type { OperationId } from '@/catalog/operations/operation-id';
import { AppError, internalError } from '@/common/errors/app-error';
import { outageRetryAfterMs } from '@/common/errors/retry-jitter';
import {
  databaseUnavailableError,
  isPostgresUnavailable,
} from '@/common/postgres/postgres-unavailable-error';
import type { RequestContext } from '@/common/request-context/request-context';
import type {
  OperationSuspensionPort,
  OperationSuspensionRefusalRecorder,
} from '@/modules/gateway/admission/application/operation-suspension.port';
import type {
  CapacityRefusalRecorder,
  ProcessPressurePort,
} from '@/modules/gateway/admission/application/process-pressure/process-pressure.port';
import { requireModelOperationEnabled } from '@/modules/gateway/admission/application/require-operation-enabled';
import type {
  SandboxAdmission,
  SandboxReservation,
} from '@/modules/gateway/admission/application/sandbox-admission';
import type { DispatchObserverPort } from '@/modules/gateway/dispatch/application/dispatch-observer.port';
import type {
  OperationTransportPort,
  PreparedDispatch,
} from '@/modules/gateway/dispatch/application/operation-transport.port';
import type { DispatchAttemptPolicy } from '@/modules/gateway/dispatch/application/policy/dispatch-attempt-policy';
import { requireTimeLeft } from '@/modules/gateway/dispatch/application/policy/dispatch-deadline';
import type {
  DispatchAttemptOutcome,
  DispatchAttemptRecordPort,
} from '@/modules/metering/public/dispatch-attempts';
import type {
  DispatchResult,
  ObserveAiServiceAttempt,
  OperationDispatcherPort,
  ResponseFor,
} from './operation-dispatcher.port';

/**
 * One dispatch and what it has observed so far: the evidence its outcome is
 * read from.
 */
interface DispatchRun<
  M extends OperationContractShape,
  O extends keyof M = keyof M,
> {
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
export class GuardedOperationDispatcher<
  M extends OperationContractShape = OperationContractMap,
> implements OperationDispatcherPort<M>
{
  constructor(
    private readonly transport: OperationTransportPort<M>,
    private readonly attempts: DispatchAttemptRecordPort,
    private readonly sandbox: SandboxAdmission,
    private readonly observer: DispatchObserverPort,
    private readonly warn: (event: string) => void,
    private readonly attemptsPolicy: DispatchAttemptPolicy,
    private readonly authorizeTrial: TrialDispatchAuthorization | undefined,
    private readonly operationSuspension: OperationSuspensionPort,
    private readonly recordSuspensionRefusal: OperationSuspensionRefusalRecorder,
    private readonly pressure: ProcessPressurePort,
    private readonly recordCapacityRefusal: CapacityRefusalRecorder,
  ) {}

  async dispatch<O extends keyof M>(
    operation: O,
    input: M[O]['input'],
    context: RequestContext,
    onAiServiceAttemptSettled?: ObserveAiServiceAttempt,
  ): Promise<DispatchResult<M[O]['output']>> {
    // The hook refuses best-effort HTTP work before this runs; this check also
    // covers background work (Speaking jobs) with no HTTP request, and the
    // race between the hook's read and this one. It runs before prepare,
    // Sandbox reservation or any attempt so a refusal costs nothing.
    if (this.pressure.hasActiveSignal()) {
      // Bounded attribution, once: the hook refused HTTP callers already, so
      // this path is background best-effort work or the race between the two
      // reads. Every catalog operation dispatches, so it is best-effort.
      this.recordCapacityRefusal('process_pressure', 'best-effort');
      throw new AppError({
        code: 'SERVICE_OVERLOADED',
        message: 'Service is temporarily overloaded',
        retryable: true,
        retryAfterMs: outageRetryAfterMs(),
        localRefusal: true,
      });
    }
    const prepared = await this.transport.prepare(operation, input, context);
    const reservation = await this.sandbox.admit(context);

    const run: DispatchRun<M, O> = {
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

  private async attempt<O extends keyof M>(
    prepared: PreparedDispatch<O, M>,
    run: DispatchRun<M, O>,
  ): Promise<DispatchResult<M[O]['output']>> {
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
    this.observer.deadlineMsRemaining(operation as OperationId, remainingMs);

    return this.call(prepared, run, {
      signal,
      deadlineMs: remainingMs,
    });
  }

  private async call<O extends keyof M>(
    prepared: PreparedDispatch<O, M>,
    run: DispatchRun<M, O>,
    window: CallWindow,
  ): Promise<DispatchResult<M[O]['output']>> {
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
    // The retry policy, attempt records, and metering observer are keyed by
    // production catalog operation ids; extended contract maps exist only in
    // tests, whose fakes key by the same string.
    const operationId = run.operation as OperationId;
    try {
      return await this.attemptsPolicy.execute(
        operationId,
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
          const beforeSendState = { failed: false };
          const beforeSend = run.context.onBeforeDownstreamSend;
          try {
            attemptId = await this.attempts.beginAttempt({
              requestId: run.context.requestId,
              organizationId,
              operation: operationId,
              environment:
                run.context.environment === AIHUB_ENVIRONMENT.sandbox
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
            // The second check point ADR-0221 requires: one gate rule,
            // shared with the graded engine, decides which operations are
            // suspended.
            await requireModelOperationEnabled(
              this.operationSuspension,
              operationId,
              run.context.environment ?? 'production',
              this.recordSuspensionRefusal,
            );
            run.callStarted = true;
            run.callInFlight = true;
            callStarted = true;
            const result = await prepared.send({
              ...next,
              deadlineMs,
              ...(beforeSend === undefined
                ? {}
                : {
                    onBeforeSend: async () => {
                      try {
                        await beforeSend();
                      } catch (error) {
                        beforeSendState.failed = true;
                        throw error;
                      }
                    },
                  }),
              onResponseReceived: (statusCode) => {
                responseStatus = statusCode;
                run.responseStatus = statusCode;
                run.hasReceivedResponse = true;
                next.onResponseReceived(statusCode);
              },
            });
            run.hasReceivedResponse = true;
            await this.record(run, attemptId, 'response_received');
            // The retry policy is keyed by production catalog operations and
            // types its send callback over the whole catalog union; this
            // dispatch's own output type is restored by the cast on return.
            return result as DispatchResult<ResponseFor<OperationId>>;
          } catch (error) {
            if (
              responseStatus === undefined &&
              (beforeSendState.failed || this.transport.isUndelivered(error)) &&
              !run.hasReceivedResponse
            ) {
              callStarted = false;
              run.callStarted = false;
              run.callInFlight = false;
            }
            await this.record(
              run,
              attemptId,
              classifyAttemptOutcome(
                responseStatus,
                !callStarted || this.transport.isUndelivered(error),
              ),
            );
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

  private async settle(error: unknown, run: DispatchRun<M>): Promise<void> {
    if (run.deadlineAbortedCall) {
      this.observer.cancelledByDeadline(run.operation as OperationId);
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
    run: DispatchRun<M>,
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
