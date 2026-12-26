import { Logger } from '@nestjs/common';

import { createRequestContext } from '@/common/request-context/request-context.factory';
import type { DownstreamAdapter } from '@/downstream/downstream-adapter';
import type { DispatchAttemptRecordPort } from '@/modules/metering/public/dispatch-attempts';
import {
  type HeldDownstreamHarness,
  settle,
  withHeldDownstreamClient,
} from '../../../../../../test/support/gateway/held-downstream.spec-support';
import { createHttpOperationDispatcher } from '../../../../../../test/support/gateway/http-operation-dispatcher.testing';

const adapter = {
  operation: 'writing.task1.grade',
  downstream: 'ai-writing',
  buildRequest: () => ({ method: 'POST', path: '/grade?who=job', body: {} }),
  parseResponse: () => ({}),
} as unknown as DownstreamAdapter<unknown, unknown>;

/** Two slots, of which one Organization alone may hold one. */
const TWO_SLOTS = { initialLimit: 2, minLimit: 2, maxLimit: 2 };

function dispatchVia(
  { client }: HeldDownstreamHarness,
  onBeforeDownstreamSend: () => Promise<void>,
  deadlineMs = 5_000,
) {
  const outcomes: string[] = [];
  const observeAttempt = jest.fn();
  const attempts: DispatchAttemptRecordPort = {
    beginAttempt: async () => 'attempt-1',
    recordOutcome: async (_organizationId, _id, outcome) => {
      outcomes.push(outcome);
    },
  };
  const sent = createHttpOperationDispatcher(
    client,
    { mint: async () => 'internal-token' },
    [adapter],
    attempts,
  ).dispatch(
    'writing.task1.grade',
    {} as never,
    createRequestContext({
      requestId: 'req_01J8QK3M7XW2P5NRTVA9BCDEFG',
      receivedAt: new Date(),
      deadlineMs,
      organizationId: 'org_a',
      scopes: [],
      onBeforeDownstreamSend,
    }),
    observeAttempt,
  );
  sent.catch(() => undefined);
  return { sent, outcomes, observeAttempt };
}

describe('the hook that runs before a downstream send (#2583)', () => {
  beforeEach(() => {
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
  });
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('does not run when no AI Service slot frees in time', async () => {
    await withHeldDownstreamClient(TWO_SLOTS, async (harness) => {
      harness.pending.push(harness.send('busy', 'org_a'));
      await harness.server.arrived(1);
      const hook = jest.fn(async () => undefined);

      const { sent, outcomes, observeAttempt } = dispatchVia(harness, hook, 50);

      expect(await settle(sent)).toMatchObject({ code: 'CONCURRENCY_LIMIT' });
      expect(hook).not.toHaveBeenCalled();
      expect(outcomes).toEqual(['not_dispatched']);
      expect(observeAttempt).not.toHaveBeenCalled();
      expect(harness.server.arrivals).toEqual(['busy']);
    });
  });

  it('runs once the slot is held and before the request leaves', async () => {
    await withHeldDownstreamClient(TWO_SLOTS, async (harness) => {
      harness.pending.push(harness.send('busy', 'org_a'));
      await harness.server.arrived(1);
      let arrivedAtHook: string[] = [];
      const { sent } = dispatchVia(harness, async () => {
        arrivedAtHook = [...harness.server.arrivals];
      });

      harness.server.answerNext();
      await harness.server.arrived(2);
      harness.server.answerNext();
      await sent;

      expect(arrivedAtHook).toEqual(['busy']);
      expect(harness.server.arrivals).toEqual(['busy', 'job']);
    });
  });

  it('sends nothing and frees the slot when the hook fails', async () => {
    await withHeldDownstreamClient(TWO_SLOTS, async (harness) => {
      const failure = new Error('ownership lost');

      const { sent, outcomes, observeAttempt } = dispatchVia(
        harness,
        async () => {
          throw failure;
        },
      );

      expect(await settle(sent)).toBe(failure);
      expect(outcomes).toEqual(['not_dispatched']);
      expect(observeAttempt).not.toHaveBeenCalled();
      harness.pending.push(harness.send('next', 'org_a', 50));
      await harness.server.arrived(1);
      expect(harness.server.arrivals).toEqual(['next']);
    });
  });
});
