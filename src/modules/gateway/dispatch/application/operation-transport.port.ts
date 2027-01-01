import type {
  OperationAdapterOutputFor,
  OperationContractMap,
  OperationContractShape,
} from '@/catalog/operations/operation-contract';
import type { RequestContext } from '@/common/request-context/request-context';
import type {
  DispatchResult,
  ObserveAiServiceAttempt,
} from '@/modules/gateway/dispatch/application/dispatcher/operation-dispatcher.port';

/** What the dispatch policy hands the transport for the one call it may make. */
export interface TransportCall {
  readonly deadlineMs: number;
  readonly signal: AbortSignal;
  /** Called with the status code once any response has arrived. */
  readonly onResponseReceived: (statusCode: number) => void;
  /** Called only when the circuit breaker admits the one HTTP action. */
  readonly onAttemptAdmitted?: () => Promise<void>;
  /**
   * Runs once the call holds an AI Service slot, right before the request
   * leaves. If it fails, nothing is sent and the slot is given back.
   */
  readonly onBeforeSend?: () => Promise<void>;
  readonly onAiServiceAttemptSettled?: ObserveAiServiceAttempt;
}

export interface PreparedDispatch<
  O extends keyof M,
  M extends OperationContractShape = OperationContractMap,
> {
  /** Makes the one downstream call; maps status, parses, and logs a failure. */
  send(
    call: TransportCall,
  ): Promise<DispatchResult<OperationAdapterOutputFor<O, M>>>;
}

/**
 * The transport half of a dispatch: selects the operation's adapter, builds
 * the request and its credentials, and performs the HTTP call. It holds no
 * admission, evidence, or deadline decision; `GuardedOperationDispatcher` owns
 * those and calls `prepare` first so a misconfigured operation fails before
 * anything is reserved or recorded.
 */
export interface OperationTransportPort<
  M extends OperationContractShape = OperationContractMap,
> {
  prepare<O extends keyof M>(
    operation: O,
    input: M[O]['input'],
    context: RequestContext,
  ): Promise<PreparedDispatch<O, M>>;
  /** True when `error` proves the request never left this process. */
  isUndelivered(error: unknown): boolean;
  /** True only for connection failures that prove the request was never sent. */
  isRetryablePreSendConnectionFailure(error: unknown): boolean;
}
