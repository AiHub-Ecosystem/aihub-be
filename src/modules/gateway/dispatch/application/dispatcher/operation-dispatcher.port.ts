import type {
  OperationAdapterOutputFor,
  OperationContractMap,
  OperationContractShape,
} from '@/catalog/operations/operation-contract';
import type { OperationId } from '@/catalog/operations/operation-id';
import type { RequestContext } from '@/common/request-context/request-context';
import type {
  MeteringModel,
  MeteringUsage,
} from '@/modules/metering/usage-recording/application/ports/metering-finalizer.port';
import type { AiServiceDispatchAttempt } from '@/modules/metering/usage-recording/application/ports/metering-telemetry.port';

/** Observes transport settlement without affecting the dispatch result. */
export type ObserveAiServiceAttempt = (
  attempt: AiServiceDispatchAttempt,
) => void;

export interface DispatchResult<TOutput> {
  readonly operation: OperationId;
  readonly data: TOutput;
  readonly downstreamMs: number;
  readonly usage?: MeteringUsage;
  readonly models?: readonly MeteringModel[];
  readonly aiProcessingMs?: number;
  readonly idempotentReplay?: boolean;
}

/** The input correlated to operation `K` by the contract map (#2260). */
export type RequestFor<K extends OperationId> =
  OperationContractMap[K]['input'];

/** The output correlated to operation `K` by the contract map (#2260). */
export type ResponseFor<K extends OperationId> =
  OperationContractMap[K]['output'];

/** The response shape returned by transport before an application hook runs. */
export type AdapterResponseFor<K extends OperationId> =
  OperationAdapterOutputFor<K>;

export interface OperationDispatcherPort<
  M extends OperationContractShape = OperationContractMap,
> {
  /**
   * Concrete implementation: `GuardedOperationDispatcher` (policy) over
   * `HttpOperationTransport` in `src/modules/gateway/dispatch/infrastructure/`, wired in
   * `GatewayModule`. The per-operation adapters the transport selects from the
   * composition-root array live in `src/downstream/<service>/`
   * (`writing/`, `speaking/`), as a source boundary, never inside a feature
   * module.
   *
   * The default `M` is the production contract map; a test may extend the
   * map with a synthetic operation instead of casting one into `OperationId`.
   */
  dispatch<O extends keyof M>(
    operation: O,
    input: M[O]['input'],
    context: RequestContext,
    onAiServiceAttemptSettled?: ObserveAiServiceAttempt,
  ): Promise<DispatchResult<OperationAdapterOutputFor<O, M>>>;
}

export const OPERATION_DISPATCHER = Symbol('OPERATION_DISPATCHER');
