import type { OperationId } from '@/catalog/operations/operation-id';
import { AppError } from '@/common/errors/app-error';
import { createRequestContext } from '@/common/request-context/request-context.factory';
import { SandboxAdmission } from '@/modules/gateway/admission/application/sandbox-admission';
import type { SandboxDispatchBudgetPort } from '@/modules/gateway/admission/application/sandbox-dispatch-budget.port';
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
import { GuardedOperationDispatcher } from './guarded-operation-dispatcher';
import type {
  DispatchResult,
  RequestFor,
  ResponseFor,
} from './operation-dispatcher.port';

const input = {} as RequestFor<'writing.task1.grade'>;
const result = {
  operation: 'writing.task1.grade',
  data: {},
  downstreamMs: 1,
} as DispatchResult<ResponseFor<'writing.task1.grade'>>;

function context(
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
    ...(options.sandbox === true ? { environment: 'sandbox' } : {}),
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  });
}

class FakeTransport implements OperationTransportPort {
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
        // The fake returns one canned result whatever the operation.
        return (await this.behavior(call)) as DispatchResult<ResponseFor<O>>;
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

function fixture(
  options: {
    admit?: boolean | Error;
    retryBudget?: DownstreamRetryBudgetPort;
    retryAfter503Safe?: boolean;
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

async function rejection(promise: Promise<unknown>): Promise<AppError> {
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

describe('GuardedOperationDispatcher', () => {
  it('records response_received and returns the transport result', async () => {
    const { dispatcher, outcomes, starts } = fixture();

    await expect(
      dispatcher.dispatch('writing.task1.grade', input, context()),
    ).resolves.toBe(result);
    expect(outcomes).toEqual(['response_received']);
    expect(starts).toMatchObject([{ environment: 'production' }]);
  });

  it('registers each send retry against the originating environment', async () => {
    const retryableFailure = new Error('connection dropped');
    const retryBudget = {
      isEnabled: () => true,
      expectedAttemptMs: () => 1,
      recordFirstAttempt: async () => true,
      reserveRetry: async () => 'admitted' as const,
    };
    const { dispatcher, starts, outcomes, transport } = fixture({
      retryBudget,
    });
    transport.undelivered = true;
    transport.retryablePreSendFailure = retryableFailure;
    let sends = 0;
    transport.behavior = async () => {
      if (++sends === 1) throw retryableFailure;
      return result;
    };

    await expect(
      dispatcher.dispatch(
        'writing.task1.grade',
        input,
        context({ sandbox: true }),
      ),
    ).resolves.toBe(result);

    expect(starts).toHaveLength(2);
    expect(starts.map(({ environment }) => environment)).toEqual([
      'sandbox',
      'sandbox',
    ]);
    expect(outcomes).toEqual(['not_dispatched', 'response_received']);
  });

  it('refuses a suspended operation before each downstream send', async () => {
    const { transport, outcomes, release, beginAttempt } = fixture();
    const suspended = new GuardedOperationDispatcher(
      transport as unknown as OperationTransportPort,
      {
        beginAttempt,
        recordOutcome: async (_organizationId, _id, outcome) => {
          outcomes.push(outcome);
        },
      },
      new SandboxAdmission(
        {
          reserve: async () => true,
          release,
          allowanceFor: jest.fn(),
        } as unknown as SandboxDispatchBudgetPort,
        jest.fn(),
      ),
      {
        deadlineMsRemaining: jest.fn(),
        cancelledByDeadline: jest.fn(),
        downstreamRetryEvent: jest.fn(),
      },
      jest.fn(),
      new DispatchAttemptPolicy(undefined, () => false),
      undefined,
      { isSuspended: async () => true },
      jest.fn(),
    );

    await expect(
      suspended.dispatch('writing.task1.grade', input, context()),
    ).rejects.toMatchObject({ code: 'AI_SERVICE_UNAVAILABLE' });
    expect(transport.calls).toHaveLength(0);
    expect(outcomes).toEqual(['not_dispatched']);
  });

  it('hands the transport the remaining deadline and a signal', async () => {
    const { dispatcher, transport } = fixture();

    await dispatcher.dispatch('writing.task1.grade', input, context());

    const [call] = transport.calls;
    expect(call?.deadlineMs).toBeGreaterThan(0);
    expect(call?.deadlineMs).toBeLessThanOrEqual(5_000);
    expect(call?.signal.aborted).toBe(false);
  });

  it('reports the remaining deadline to the observer before the call', async () => {
    const { dispatcher, deadlineMsRemaining } = fixture();

    await dispatcher.dispatch('writing.task1.grade', input, context());

    expect(deadlineMsRemaining).toHaveBeenCalledWith(
      'writing.task1.grade',
      expect.any(Number),
    );
  });

  it('reports a call cancelled by the deadline to the observer', async () => {
    const { dispatcher, transport, cancelledByDeadline } = fixture();
    transport.behavior = (call) =>
      new Promise((_resolve, reject) => {
        call.signal.addEventListener('abort', () =>
          reject(new Error('aborted')),
        );
      });

    await expect(
      dispatcher.dispatch(
        'writing.task1.grade',
        input,
        context({ deadlineMs: 20 }),
      ),
    ).rejects.toThrow('aborted');

    expect(cancelledByDeadline).toHaveBeenCalledWith('writing.task1.grade');
  });

  describe('outcome classification', () => {
    it('records response_received when a status arrived before the failure', async () => {
      const { dispatcher, transport, outcomes } = fixture();
      transport.behavior = async (call) => {
        call.onResponseReceived(500);
        throw new AppError({
          code: 'AI_SERVICE_ERROR',
          message: 'x',
          retryable: true,
        });
      };

      await rejection(
        dispatcher.dispatch('writing.task1.grade', input, context()),
      );

      expect(outcomes).toEqual(['response_received']);
    });

    it('records outcome_unknown when the call may have left the process', async () => {
      const { dispatcher, transport, outcomes, release } = fixture();
      transport.behavior = async () => {
        throw new Error('socket hang up');
      };

      await expect(
        dispatcher.dispatch('writing.task1.grade', input, context()),
      ).rejects.toThrow('socket hang up');

      expect(outcomes).toEqual(['outcome_unknown']);
      expect(release).not.toHaveBeenCalled();
    });

    it('records not_dispatched and releases a Sandbox reservation when the call never left', async () => {
      const { dispatcher, transport, outcomes, release } = fixture();
      transport.undelivered = true;
      transport.behavior = async () => {
        throw new Error('connection refused');
      };

      await expect(
        dispatcher.dispatch(
          'writing.task1.grade',
          input,
          context({ sandbox: true }),
        ),
      ).rejects.toThrow('connection refused');

      expect(outcomes).toEqual(['not_dispatched']);
      expect(release).toHaveBeenCalledWith(
        'org_test',
        'req_01J8QK3M7XW2P5NRTVA9BCDEFG',
      );
    });

    it('keeps the reservation when a 503 retry is refused by its budget', async () => {
      const retryBudget: DownstreamRetryBudgetPort = {
        isEnabled: () => true,
        expectedAttemptMs: () => 100,
        recordFirstAttempt: async () => true,
        reserveRetry: async () => 'exhausted',
      };
      const { dispatcher, transport, outcomes, release } = fixture({
        retryBudget,
        retryAfter503Safe: true,
      });
      transport.behavior = async (call) => {
        call.onResponseReceived(503);
        throw new AppError({
          code: 'AI_SERVICE_ERROR',
          message: 'downstream error',
          retryable: true,
          downstreamStatus: 503,
          retryAfterMs: 0,
        });
      };

      await expect(
        dispatcher.dispatch(
          'writing.task1.grade',
          input,
          context({ sandbox: true }),
        ),
      ).rejects.toMatchObject({ downstreamStatus: 503 });

      expect(transport.calls).toHaveLength(1);
      expect(outcomes).toEqual(['response_received']);
      expect(release).not.toHaveBeenCalled();
    });

    it('keeps the reservation when a pre-send retry failure follows a 503 response', async () => {
      const retryBudget: DownstreamRetryBudgetPort = {
        isEnabled: () => true,
        expectedAttemptMs: () => 100,
        recordFirstAttempt: async () => true,
        reserveRetry: async () => 'admitted',
      };
      const { dispatcher, transport, outcomes, release } = fixture({
        retryBudget,
        retryAfter503Safe: true,
      });
      const refused = new Error('connection refused');
      transport.undelivered = true;
      transport.retryablePreSendFailure = refused;
      let sends = 0;
      transport.behavior = async (call) => {
        if (++sends === 1) {
          call.onResponseReceived(503);
          throw new AppError({
            code: 'AI_SERVICE_ERROR',
            message: 'downstream error',
            retryable: true,
            downstreamStatus: 503,
            retryAfterMs: 0,
          });
        }
        throw refused;
      };

      await expect(
        dispatcher.dispatch(
          'writing.task1.grade',
          input,
          context({ sandbox: true }),
        ),
      ).rejects.toBe(refused);

      expect(transport.calls).toHaveLength(4);
      expect(outcomes).toEqual([
        'response_received',
        'not_dispatched',
        'not_dispatched',
        'not_dispatched',
      ]);
      expect(release).not.toHaveBeenCalled();
    });

    it('keeps the Sandbox reservation when the outcome is unknown', async () => {
      const { dispatcher, transport, release } = fixture();
      transport.behavior = async () => {
        throw new Error('socket hang up');
      };

      await expect(
        dispatcher.dispatch(
          'writing.task1.grade',
          input,
          context({ sandbox: true }),
        ),
      ).rejects.toThrow('socket hang up');

      expect(release).not.toHaveBeenCalled();
    });
  });

  describe('Sandbox admission', () => {
    it('refuses with QUOTA_EXCEEDED before any attempt begins', async () => {
      const { dispatcher, beginAttempt, transport } = fixture({ admit: false });

      const error = await rejection(
        dispatcher.dispatch(
          'writing.task1.grade',
          input,
          context({ sandbox: true }),
        ),
      );

      expect(error.code).toBe('QUOTA_EXCEEDED');
      expect(beginAttempt).not.toHaveBeenCalled();
      expect(transport.calls).toHaveLength(0);
    });

    it('answers a non-retryable internal error when the budget store fails for a non-database reason', async () => {
      const { dispatcher, beginAttempt } = fixture({
        admit: new Error('down'),
      });

      const error = await rejection(
        dispatcher.dispatch(
          'writing.task1.grade',
          input,
          context({ sandbox: true }),
        ),
      );

      expect(error.code).toBe('INTERNAL_ERROR');
      expect(error.retryable).toBe(false);
      expect(beginAttempt).not.toHaveBeenCalled();
    });

    it('does not touch the budget for a production request', async () => {
      const { dispatcher, reserve } = fixture();

      await dispatcher.dispatch('writing.task1.grade', input, context());

      expect(reserve).not.toHaveBeenCalled();
    });

    it('releases the reservation when the deadline passes during admission', async () => {
      const { dispatcher, reserve, release, beginAttempt } = fixture();
      const controller = new AbortController();
      reserve.mockImplementationOnce(async () => {
        controller.abort();
        return true;
      });

      const error = await rejection(
        dispatcher.dispatch(
          'writing.task1.grade',
          input,
          context({ sandbox: true, signal: controller.signal }),
        ),
      );

      expect(error.code).toBe('AI_SERVICE_TIMEOUT');
      expect(release.mock.calls).toEqual([
        ['org_test', 'req_01J8QK3M7XW2P5NRTVA9BCDEFG'],
      ]);
      expect(beginAttempt).not.toHaveBeenCalled();
    });

    it('warns and still fails the request when a release fails', async () => {
      const { dispatcher, reserve, release, warn } = fixture();
      const controller = new AbortController();
      reserve.mockImplementationOnce(async () => {
        controller.abort();
        return true;
      });
      release.mockRejectedValueOnce(new Error('db down'));

      const error = await rejection(
        dispatcher.dispatch(
          'writing.task1.grade',
          input,
          context({ sandbox: true, signal: controller.signal }),
        ),
      );

      expect(error.code).toBe('AI_SERVICE_TIMEOUT');
      expect(warn).toHaveBeenCalledWith(
        'sandbox_dispatch_reservation_release_failed',
      );
    });
  });

  describe('deadline', () => {
    it('times out without reserving or beginning an attempt when already aborted', async () => {
      const { dispatcher, reserve, beginAttempt } = fixture();
      const controller = new AbortController();
      controller.abort();

      const error = await rejection(
        dispatcher.dispatch(
          'writing.task1.grade',
          input,
          context({ sandbox: true, signal: controller.signal }),
        ),
      );

      expect(error.code).toBe('AI_SERVICE_TIMEOUT');
      expect(reserve).not.toHaveBeenCalled();
      expect(beginAttempt).not.toHaveBeenCalled();
    });

    it('times out before the call when the deadline passes while the attempt begins', async () => {
      const { dispatcher, beginAttempt, transport, outcomes } = fixture();
      const controller = new AbortController();
      beginAttempt.mockImplementationOnce(async () => {
        controller.abort();
        return 'attempt-1';
      });

      const error = await rejection(
        dispatcher.dispatch(
          'writing.task1.grade',
          input,
          context({ signal: controller.signal }),
        ),
      );

      expect(error.code).toBe('AI_SERVICE_TIMEOUT');
      expect(transport.calls).toHaveLength(0);
      expect(outcomes).toEqual(['not_dispatched']);
    });
  });

  it('fails closed when dispatch evidence cannot be opened', async () => {
    const { dispatcher, beginAttempt, transport } = fixture();
    beginAttempt.mockRejectedValueOnce(new Error('db down'));

    const error = await rejection(
      dispatcher.dispatch('writing.task1.grade', input, context()),
    );

    expect(error.code).toBe('INTERNAL_ERROR');
    expect(error.retryable).toBe(false);
    expect(transport.calls).toHaveLength(0);
  });

  it('answers a retryable 503 when the attempt record cannot be written because Postgres is down', async () => {
    const { dispatcher, beginAttempt, transport } = fixture();
    beginAttempt.mockRejectedValueOnce(
      Object.assign(new Error('Connection terminated unexpectedly'), {
        name: 'PrismaClientInitializationError',
        code: 'P1001',
      }),
    );

    const error = await rejection(
      dispatcher.dispatch('writing.task1.grade', input, context()),
    );

    expect(error).toMatchObject({
      code: 'DATABASE_UNAVAILABLE',
      httpStatus: 503,
      retryable: true,
    });
    expect(error.retryAfterMs).toBeGreaterThanOrEqual(1_000);
    expect(error.retryAfterMs).toBeLessThan(2_000);
    expect(transport.calls).toHaveLength(0);
  });

  it('prepares the transport before admitting, so a bad operation never reserves', async () => {
    const { dispatcher, transport, reserve } = fixture();
    transport.prepare = async () => {
      throw new Error('no adapter');
    };

    await expect(
      dispatcher.dispatch(
        'writing.task1.grade',
        input,
        context({ sandbox: true }),
      ),
    ).rejects.toThrow('no adapter');

    expect(reserve).not.toHaveBeenCalled();
  });
});
