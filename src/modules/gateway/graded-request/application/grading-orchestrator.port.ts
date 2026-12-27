import type {
  OperationContractMap,
  OperationContractShape,
} from '@/catalog/operations/operation-contract';
import type { AihubEnvironment } from '@/common/request-context/aihub-environment';
import type { UserIdentityMode } from '@/common/request-context/request-context';
import {
  type DispatchResult,
  type ObserveAiServiceAttempt,
} from '@/modules/gateway/dispatch/application/dispatcher/operation-dispatcher.port';
import type { CompletionWriteFor } from '@/modules/idempotency/application/idempotency-repository.port';
import type { IdempotencyBackgroundLifecycle } from '@/modules/idempotency/application/idempotency-service.port';
import type { CompletedIdempotencyReplay } from '@/modules/idempotency/public/idempotency-operation';
import type { MeteringResultSnapshot } from '@/modules/metering/public/stored-metering-evidence';

export interface GradingRequestMetadata {
  readonly requestId: string;
  readonly receivedAt: Date;
  readonly signal: AbortSignal;
  /** Called only when work crosses the idempotency gate into dispatch. */
  readonly onDispatchStart?: () => void;
  /**
   * Called when the AI Service result is available, before persistence and
   * metering, with the dispatch result (#498). A later persistence failure
   * must still be metered as work the provider ran.
   */
  readonly onAiServiceResultAvailable?: (
    result: DispatchResult<unknown>,
  ) => void;
  readonly onAiServiceAttemptSettled?: ObserveAiServiceAttempt;
  readonly onBeforeDownstreamSend?: () => Promise<void>;
  readonly organizationId: string;
  readonly apiKeyId: string;
  readonly environment: AihubEnvironment;
  readonly userId: string;
  readonly identityMode?: UserIdentityMode;
  readonly scopes: readonly string[];
}

/**
 * The command for one operation `K` of contract map `M`: the operation
 * literal and that operation's own input type travel together (#2260), so a
 * command cannot name one operation and carry another operation's input.
 */
export type CommandFor<
  K extends keyof M,
  M extends OperationContractShape = OperationContractMap,
> = GradingRequestMetadata & {
  readonly operation: K;
  readonly input: M[K]['input'];
  readonly idempotencyKey?: string;
  readonly backgroundLifecycle?: IdempotencyBackgroundLifecycle;
  /**
   * Snapshots the Metering evidence stored with a completed result (#510).
   * Forwarded to the idempotency execution so the evidence is written by
   * the same statement that stores the result.
   */
  readonly storeMeteringEvidence?: (
    snapshot: MeteringResultSnapshot,
  ) => unknown;
  /**
   * Runs immediately before dispatch, after admission and idempotency claim
   * succeed (#2596). Returns a release callback invoked if dispatch or
   * pre-storage validation fails before completion commits.
   */
  readonly beforeDispatch?: () => Promise<() => Promise<void>>;
  /**
   * Runs after dispatch and before the result is stored (#2411): a throw
   * fails the attempt with that error instead of storing the result.
   */
  readonly beforeResultStored?: (
    result: DispatchResult<unknown>,
  ) => Promise<void>;
  /**
   * Builds the write of a side record in the same transaction as the
   * idempotency completion (#2411), or `undefined` for none. A non-undefined
   * return replaces the stored response body so the first response equals
   * every replay in its data; the envelope's `meta.timing.downstream_ms` is
   * `0` on a replay. `undefined` keeps the body already stored.
   */
  readonly completionWrite?: CompletionWriteFor;
  readonly completedReplay?: CompletedIdempotencyReplay;
};

/**
 * The minimal shape every dispatch command satisfies, correlated by the
 * contract map `M`: the union of `CommandFor<K, M>` over every key of `M`.
 * The default `M` is the production contract map, whose keys are exactly
 * the catalog's `OperationId` set, so adding a catalog entry widens this
 * automatically once its contract entry exists — no edit here.
 */
export type BaseGradingCommand<
  M extends OperationContractShape = OperationContractMap,
> = {
  readonly [K in keyof M]: CommandFor<K, M>;
}[keyof M];

/**
 * The grading port both feature modules dispatch through. Declared and bound
 * by the Gateway module: `GradingOrchestrator` (this folder) dispatches via
 * `GuardedOperationDispatcher` over `HttpOperationTransport`, whose per-operation adapters live in
 * `src/downstream/writing/` and `src/downstream/speaking/`. Feature modules
 * deliberately own no adapter of their own — the source-boundary rule in
 * AGENTS.md puts pure adapters in `src/downstream` rather than in a feature
 * module.
 */
export interface GradingOrchestratorPort<
  M extends OperationContractShape = OperationContractMap,
> {
  execute<K extends keyof M>(
    command: CommandFor<K, M>,
  ): Promise<DispatchResult<M[K]['output']>>;
}

export const GRADING_ORCHESTRATOR = Symbol('GRADING_ORCHESTRATOR');
