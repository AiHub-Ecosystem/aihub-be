import { internalError } from '@/common/errors/app-error';
import { isRecord } from '@/common/is-record';
import type { TSchema } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';

import {
  OPERATION_CATALOG,
  type OperationDef,
} from '@/catalog/operations/operation-catalog';
import type {
  OperationContractMap,
  OperationContractShape,
} from '@/catalog/operations/operation-contract';
import type { OperationId } from '@/catalog/operations/operation-id';
import { createRequestContext } from '@/common/request-context/request-context.factory';
import {
  WritingV2StoredGradeResponseSchema,
  hasBoundedWritingV2DataMicroKeys,
} from '@/contracts/writing/v2/grading';
import {
  readDispatchTelemetry,
  withDispatchTelemetry,
} from '@/modules/gateway/dispatch/application/dispatch-telemetry';
import {
  type DispatchResult,
  type OperationDispatcherPort,
} from '@/modules/gateway/dispatch/application/dispatcher/operation-dispatcher.port';
import type {
  IdempotencyServicePort,
  IdempotencyWorkContext,
  MeteringEvidenceCompletion,
} from '@/modules/idempotency/application/idempotency-service.port';
import { idempotencyEnvironment } from '@/modules/idempotency/public/idempotency-operation';
import type { MeteringResultSnapshot } from '@/modules/metering/public/stored-metering-evidence';
import type {
  CommandFor,
  GradingOrchestratorPort,
} from './grading-orchestrator.port';

/**
 * The dispatch telemetry of a result being stored, in the snapshot shape
 * the metering evidence provider consumes (#510). Only graded results
 * carry telemetry; anything absent stays out.
 */
export function meteringSnapshotFromResult(
  result: unknown,
  completion: MeteringEvidenceCompletion,
  completedAt: Date,
): MeteringResultSnapshot {
  if (!isRecord(result)) return { completion, completedAt };
  const telemetry = readDispatchTelemetry(result);
  return {
    completion,
    completedAt,
    ...(telemetry.usage === undefined ? {} : { usage: telemetry.usage }),
    ...(telemetry.models === undefined ? {} : { models: telemetry.models }),
    ...(telemetry.aiProcessingMs === undefined
      ? {}
      : { aiProcessingMs: telemetry.aiProcessingMs }),
    ...(typeof result['downstreamMs'] === 'number'
      ? { downstreamMs: result['downstreamMs'] }
      : {}),
  };
}

export type CatalogLookup = Readonly<
  Record<
    string,
    Pick<OperationDef, 'timeoutMs' | 'idempotency' | 'responseContract'>
  >
>;

function isMalformed(
  value: Record<string, unknown>,
  operation: string,
): boolean {
  return (
    value['operation'] !== operation ||
    typeof value['downstreamMs'] !== 'number' ||
    !Number.isFinite(value['downstreamMs']) ||
    value['downstreamMs'] < 0 ||
    !('data' in value)
  );
}

function decodeStoredResult<
  K extends keyof M,
  M extends OperationContractShape,
>(
  value: unknown,
  operation: K,
  def: Pick<OperationDef, 'responseContract'>,
  source: 'stored' | 'fresh' = 'stored',
): DispatchResult<M[K]['output']> {
  const operationName = String(operation);
  const data =
    isRecord(value) &&
    !isMalformed(value, operationName) &&
    def.responseContract !== 'unresolved'
      ? parseStoredData(def.responseContract, value['data'], operationName)
      : undefined;
  if (!isRecord(value) || data === undefined) {
    const operationGroup = operationName.split('.')[0] ?? 'graded';
    const label = `${operationGroup[0]?.toUpperCase()}${operationGroup.slice(1)}`;
    throw internalError(
      source === 'stored'
        ? `stored ${label} grading response is malformed`
        : `${label} response is malformed`,
    );
  }

  // Stored bodies and idempotency records are keyed by production catalog
  // operation ids; the result object is typed to that vocabulary even when
  // a test-extended contract map dispatched the command.
  return withDispatchTelemetry(
    {
      operation: operation as OperationId,
      data,
      downstreamMs: value['downstreamMs'] as number,
    },
    readDispatchTelemetry(value),
  );
}

/**
 * A stored body may have been written by a newer release that added members
 * (#754), so unknown members are cleaned away rather than refused. `Convert`
 * stays out: a known member of the wrong type is still a malformed body.
 */
function parseStoredData(
  contract: TSchema,
  data: unknown,
  operation: string,
): unknown {
  // Older completed Writing v2 results lack this field; preserve their shape
  // on replay. Fresh provider responses remain strict in the adapter.
  const storedContract =
    isRecord(data) &&
    (operation === 'writing.v2.task1.grade' ||
      operation === 'writing.v2.task2.grade') &&
    !('error_priority' in data)
      ? WritingV2StoredGradeResponseSchema
      : contract;
  try {
    const parsed = Value.Parse(
      ['Clone', 'Clean', 'Default', 'Assert', 'Decode'],
      storedContract,
      data,
    );
    if (
      (operation === 'writing.v2.task1.grade' ||
        operation === 'writing.v2.task2.grade') &&
      !hasBoundedWritingV2DataMicroKeys(
        isRecord(parsed) ? parsed['data_micro'] : undefined,
      )
    ) {
      return undefined;
    }
    return parsed;
  } catch {
    return undefined;
  }
}

export class GradingOrchestrator<
  M extends OperationContractShape = OperationContractMap,
> implements GradingOrchestratorPort<M>
{
  constructor(
    private readonly dispatcher: OperationDispatcherPort<M>,
    private readonly idempotency: IdempotencyServicePort,
    private readonly catalog: CatalogLookup = OPERATION_CATALOG,
  ) {}

  async execute<K extends keyof M>(
    command: CommandFor<K, M>,
  ): Promise<DispatchResult<M[K]['output']>> {
    const operation = String(command.operation);
    const def = this.catalog[operation];
    if (def === undefined) {
      throw internalError(`Unknown operation: ${operation}`);
    }
    const context = createRequestContext({
      requestId: command.requestId,
      receivedAt: command.receivedAt,
      deadlineMs: def.timeoutMs,
      organizationId: command.organizationId,
      apiKeyId: command.apiKeyId,
      environment: command.environment,
      userId: command.userId,
      ...(command.identityMode === undefined
        ? {}
        : { identityMode: command.identityMode }),
      ...(command.idempotencyKey === undefined
        ? {}
        : { idempotencyKey: command.idempotencyKey }),
      scopes: command.scopes,
      signal: command.signal,
      ...(command.onBeforeDownstreamSend === undefined
        ? {}
        : { onBeforeDownstreamSend: command.onBeforeDownstreamSend }),
    });

    const dispatch = async (
      work?: IdempotencyWorkContext,
    ): Promise<DispatchResult<M[K]['output']>> => {
      const release = await command.beforeDispatch?.();
      command.onDispatchStart?.();
      try {
        const result = await this.dispatcher.dispatch(
          command.operation,
          command.input,
          work === undefined
            ? context
            : { ...context, signal: work.signal, deadlineAt: work.deadlineAt },
          command.onAiServiceAttemptSettled,
        );
        command.onAiServiceResultAvailable?.(result);
        await command.beforeResultStored?.(result);
        if (
          command.operation === 'writing.v2.standalone-micro-exercises.create'
        ) {
          return decodeStoredResult<K, M>(
            result,
            command.operation,
            def,
            'fresh',
          );
        }
        // The retained micro route is the only contract whose adapter and
        // public response differ; it is schema-checked in the branch above.
        return result;
      } catch (error) {
        await release?.().catch(() => undefined);
        throw error;
      }
    };

    if (def.idempotency === 'none') {
      return dispatch();
    }

    const preloadedReplay = command.completedReplay;
    if (preloadedReplay !== undefined) {
      if (
        preloadedReplay.responseStatus < 200 ||
        preloadedReplay.responseStatus >= 300
      ) {
        throw internalError(
          'stored idempotency response status is not successful',
        );
      }
      return {
        ...decodeStoredResult<K, M>(
          preloadedReplay.responseBody,
          command.operation,
          def,
        ),
        // The one documented exception to first-equals-replay: the integration
        // guide promises timing.downstream_ms: 0 on a replayed response
        // (docs/integration-guide.md), because no downstream work happens now.
        downstreamMs: 0,
        idempotentReplay: true,
      };
    }

    const execution = await this.idempotency.execute(
      {
        organizationId: command.organizationId,
        // Idempotency records are keyed by production catalog operation ids.
        operation: operation as OperationId,
        environment: idempotencyEnvironment(command.environment),
        ...(command.idempotencyKey === undefined
          ? {}
          : { idempotencyKey: command.idempotencyKey }),
        actorId: command.userId,
        requestBody: command.input,
        requestId: command.requestId,
        timeoutMs: def.timeoutMs,
        signal: context.signal,
        deadlineAt: context.deadlineAt,
        ...(command.backgroundLifecycle === undefined
          ? {}
          : { backgroundLifecycle: command.backgroundLifecycle }),
        ...(command.storeMeteringEvidence === undefined
          ? {}
          : {
              storeMeteringEvidence: (
                result: unknown,
                completion: MeteringEvidenceCompletion,
                completedAt: Date,
              ) =>
                command.storeMeteringEvidence?.(
                  meteringSnapshotFromResult(result, completion, completedAt),
                ),
            }),
        ...(command.completionWrite === undefined
          ? {}
          : { completionWrite: command.completionWrite }),
      },
      dispatch,
      (value) => decodeStoredResult<K, M>(value, command.operation, def),
    );

    return execution.replay
      ? { ...execution.result, downstreamMs: 0, idempotentReplay: true }
      : execution.result;
  }
}
