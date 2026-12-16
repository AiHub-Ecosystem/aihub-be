import { SandboxAdmission } from '@/modules/gateway/admission/application/sandbox-admission';
import type { SandboxDispatchBudgetPort } from '@/modules/gateway/admission/application/sandbox-dispatch-budget.port';
import type { OperationTransportPort } from '@/modules/gateway/dispatch/application/operation-transport.port';
import { DispatchAttemptPolicy } from '@/modules/gateway/dispatch/application/policy/dispatch-attempt-policy';
import {
  context,
  fixture,
  input,
  result,
} from '../../../../../../test/support/gateway/guarded-operation-dispatcher.spec-support';
import { GuardedOperationDispatcher } from './guarded-operation-dispatcher';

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
      // oxlint-disable-next-line typescript/no-unnecessary-type-assertion -- the fixture is a partial transport
      transport as unknown as OperationTransportPort,
      {
        beginAttempt,
        recordOutcome: async (_organizationId, _id, outcome) => {
          outcomes.push(outcome);
        },
      },
      new SandboxAdmission(
        // oxlint-disable-next-line typescript/no-unnecessary-type-assertion -- the fixture is a partial budget port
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
      { hasActiveSignal: () => false },
      () => undefined,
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
});
