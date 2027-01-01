import type { OperationAdapterOutputFor } from '@/catalog/operations/operation-contract';
import type { OperationId } from '@/catalog/operations/operation-id';
import { AppError } from '@/common/errors/app-error';
import { createRequestContext } from '@/common/request-context/request-context.factory';
import type { ProcessPressurePort } from '@/modules/gateway/admission/application/process-pressure/process-pressure.port';
import { SandboxAdmission } from '@/modules/gateway/admission/application/sandbox-admission';
import type { SandboxDispatchBudgetPort } from '@/modules/gateway/admission/application/sandbox-dispatch-budget.port';
import { GuardedOperationDispatcher } from '@/modules/gateway/dispatch/application/dispatcher/guarded-operation-dispatcher';
import type {
  DispatchResult,
  RequestFor,
} from '@/modules/gateway/dispatch/application/dispatcher/operation-dispatcher.port';
import type {
  OperationTransportPort,
  PreparedDispatch,
  TransportCall,
} from '@/modules/gateway/dispatch/application/operation-transport.port';
import { DispatchAttemptPolicy } from '@/modules/gateway/dispatch/application/policy/dispatch-attempt-policy';
import type { DownstreamRetryBudgetPort } from '@/modules/gateway/dispatch/application/policy/downstream-retry-budget.port';
import type {
  DispatchAttemptOutcome,
  DispatchAttemptRecordPort,
  DispatchAttemptStart,
} from '@/modules/metering/public/dispatch-attempts';

export const input = {} as RequestFor<'writing.task1.grade'>;
export const result = {
  operation: 'writing.task1.grade',
  data: {},
  downstreamMs: 1,
} as DispatchResult<OperationAdapterOutputFor<'writing.task1.grade'>>;

export function context(
  options: {
    sandbox?: boolean;
    deadlineMs?: number;
    signal?: AbortSignal;
  } = {},
) {
  return createRequestContext({
    requestId: 'req_01J8QK3M7XW2P5NRTVA9BCDEFG',
    receivedAt: new Date(),
    deadlineMs: options.deadlineMs ?? 5_000,
    organizationId: 'org_test',
    scopes: [],
    ...(options.sandbox === true ? { environment: 'sandbox' as const } : {}),
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  });
}

export class FakeTransport implements OperationTransportPort {
  readonly calls: TransportCall[] = [];
  undelivered = false;
  retryablePreSendFailure: unknown;
  behavior: (call: TransportCall) => Promise<typeof result> = async () =>
    result;

  async prepare<O extends OperationId>(): Promise<PreparedDispatch<O>> {
    return {
      send: async (call) => {
        this.calls.push(call);
        await call.onAttemptAdmitted?.();
        await call.onBeforeSend?.();
        // The fake returns one canned result whatever the operation.
        // This fake's canned task 1 result is used only by the writing task tests.
        return (await this.behavior(call)) as DispatchResult<
          OperationAdapterOutputFor<O>
        >;
      },
    };
  }

  isUndelivered(): boolean {
    return this.undelivered;
  }

  isRetryablePreSendConnectionFailure(error: unknown): boolean {
    return error === this.retryablePreSendFailure;
  }
}

export function fixture(
  options: {
    admit?: boolean | Error;
    retryBudget?: DownstreamRetryBudgetPort;
    retryAfter503Safe?: boolean;
    pressure?: ProcessPressurePort;
    recordRefusal?: (kind: 'process_pressure', tier: string) => void;
  } = {},
) {
  const transport = new FakeTransport();
  const starts: DispatchAttemptStart[] = [];
  const outcomes: DispatchAttemptOutcome[] = [];
  const beginAttempt = jest.fn(async (input: DispatchAttemptStart) => {
    starts.push(input);
    return `attempt-${starts.length}`;
  });
  const attempts: DispatchAttemptRecordPort = {
    beginAttempt,
    recordOutcome: jest.fn(async (_organizationId, _id, outcome) => {
      outcomes.push(outcome);
    }),
  };
  const reserve = jest.fn(async () => {
    if (options.admit instanceof Error) {
      throw options.admit;
    }
    return options.admit ?? true;
  });
  const release = jest.fn(async () => undefined);
  const budget = {
    reserve,
    release,
    allowanceFor: jest.fn(),
  } as unknown as SandboxDispatchBudgetPort;
  const warn = jest.fn();
  const deadlineMsRemaining = jest.fn();
  const cancelledByDeadline = jest.fn();
  const dispatcher = new GuardedOperationDispatcher(
    transport,
    attempts,
    new SandboxAdmission(budget, warn),
    {
      deadlineMsRemaining,
      cancelledByDeadline,
      downstreamRetryEvent: jest.fn(),
    },
    warn,
    new DispatchAttemptPolicy(
      options.retryBudget,
      (error) => transport.isRetryablePreSendConnectionFailure(error),
      undefined,
      () => 0,
      () => 0,
      async () => true,
      () => options.retryAfter503Safe === true,
    ),
    undefined,
    { isSuspended: async () => false },
    jest.fn(),
    options.pressure ?? { hasActiveSignal: () => false },
    options.recordRefusal ?? (() => undefined),
  );
  return {
    dispatcher,
    transport,
    beginAttempt,
    starts,
    outcomes,
    reserve,
    release,
    warn,
    deadlineMsRemaining,
    cancelledByDeadline,
  };
}

export async function rejection(promise: Promise<unknown>): Promise<AppError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof AppError) {
      return error;
    }
    throw error;
  }
  throw new Error('expected rejection');
}
