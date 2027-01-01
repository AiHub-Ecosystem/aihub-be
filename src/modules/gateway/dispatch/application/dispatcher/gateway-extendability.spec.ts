import { OPERATION_CATALOG } from '@/catalog/operations/operation-catalog';
import type {
  OperationAdapterOutputFor,
  OperationContractMap,
} from '@/catalog/operations/operation-contract';
import type { RequestContext } from '@/common/request-context/request-context';
import type { SpeakingGradeResponse } from '@/contracts/speaking/grading';
import type { GradeResponse } from '@/contracts/writing/grading';
import {
  type CatalogLookup,
  GradingOrchestrator,
} from '@/modules/gateway/graded-request/application/grading-orchestrator';
import type { GradingRequestMetadata } from '@/modules/gateway/graded-request/application/grading-orchestrator.port';
import type {
  IdempotencyExecution,
  IdempotencyExecutionInput,
  IdempotencyReplayDecoder,
  IdempotencyServicePort,
  IdempotencyWork,
} from '@/modules/idempotency/application/idempotency-service.port';
import {
  type DispatchResult,
  type OperationDispatcherPort,
} from './operation-dispatcher.port';

/**
 * Test-only contract extension (#2260): the synthetic echo operations join
 * the production map as typed entries, so the orchestrator and its fake
 * dispatcher dispatch them through the same correlated seam as real
 * operations — no cast carries a synthetic operation into `OperationId`.
 */
type EchoContracts = OperationContractMap & {
  readonly 'writing.echo.grade': {
    readonly input: { readonly essay: string };
    readonly output: GradeResponse;
  };
  readonly 'speaking.echo': {
    readonly input: { readonly text: string };
    readonly output: SpeakingGradeResponse;
  };
};

const writingData: GradeResponse = {
  overall_band: 7,
  language: 'vi',
  criteria: [],
  summary: '',
  suggestions: [],
  next_steps: [],
  annotations: [],
};
const speakingData = {} as SpeakingGradeResponse;
const receivedAt = new Date('2026-09-27T04:00:00.000Z');

function metadata(signal: AbortSignal): GradingRequestMetadata {
  return {
    requestId: 'req-fifth',
    receivedAt,
    signal,
    organizationId: 'org-fifth',
    apiKeyId: 'key-fifth',
    environment: 'production',
    userId: 'user-fifth',
    scopes: ['writing.grade', 'speaking.grade'],
  };
}

function fixture(catalog: CatalogLookup) {
  const calls: Array<{
    operation: string;
    input: unknown;
    context: RequestContext;
  }> = [];
  const executions: IdempotencyExecutionInput[] = [];
  const workSignal = new AbortController().signal;
  const workDeadline = new Date('2026-09-27T04:02:00.000Z');
  const dispatcher: OperationDispatcherPort<EchoContracts> = {
    dispatch: async <O extends keyof EchoContracts>(
      operation: O,
      input: EchoContracts[O]['input'],
      context: RequestContext,
    ) => {
      calls.push({ operation, input, context });
      return {
        operation,
        data: operation.startsWith('writing.') ? writingData : speakingData,
        downstreamMs: 23,
      } as DispatchResult<OperationAdapterOutputFor<O, EchoContracts>>;
    },
  };
  const idempotency: IdempotencyServicePort = {
    async execute<T>(
      input: IdempotencyExecutionInput,
      work: IdempotencyWork<T>,
      _decodeReplay: IdempotencyReplayDecoder<T>,
    ): Promise<IdempotencyExecution<T>> {
      executions.push(input);
      const result = await work({
        signal: workSignal,
        deadlineAt: workDeadline,
      });
      return { result, replay: false };
    },
  };
  const orchestrator = new GradingOrchestrator<EchoContracts>(
    dispatcher,
    idempotency,
    catalog,
  );
  return { orchestrator, calls, executions, workSignal, workDeadline };
}

describe('Gateway operation extensibility', () => {
  it('dispatches a fifth Writing operation through the catalog entry and adapter alone', async () => {
    const catalog = {
      ...OPERATION_CATALOG,
      'writing.echo.grade': {
        ...OPERATION_CATALOG['writing.task1.grade'],
        timeoutMs: 5_000,
      },
    };
    const { orchestrator, calls, executions, workSignal, workDeadline } =
      fixture(catalog);
    const signal = new AbortController().signal;

    const result = await orchestrator.execute({
      ...metadata(signal),
      operation: 'writing.echo.grade',
      input: { essay: 'x' },
    });

    expect(result).toMatchObject({ operation: 'writing.echo.grade' });
    expect(executions).toHaveLength(1);
    expect(executions[0]).toMatchObject({
      operation: 'writing.echo.grade',
      timeoutMs: 5_000,
      signal,
      deadlineAt: new Date(receivedAt.getTime() + 5_000),
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.context).toMatchObject({
      signal: workSignal,
      deadlineAt: workDeadline,
    });
  });

  it('dispatches a fifth Speaking operation without the idempotency boundary', async () => {
    const catalog = {
      ...OPERATION_CATALOG,
      'speaking.echo': {
        ...OPERATION_CATALOG['speaking.grading'],
        idempotency: 'none' as const,
        timeoutMs: 7_000,
      },
    };
    const { orchestrator, calls, executions } = fixture(catalog);
    const signal = new AbortController().signal;

    const result = await orchestrator.execute({
      ...metadata(signal),
      operation: 'speaking.echo',
      input: { text: 'x' },
    });

    expect(result).toMatchObject({ operation: 'speaking.echo' });
    expect(executions).toHaveLength(0);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.context).toMatchObject({
      signal,
      deadlineAt: new Date(receivedAt.getTime() + 7_000),
    });
  });
});
