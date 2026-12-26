import { AppError } from '@/common/errors/app-error';
import type { DownstreamRetryBudgetPort } from '@/modules/gateway/dispatch/application/policy/downstream-retry-budget.port';
import {
  context,
  fixture,
  input,
  rejection,
} from '../../../../../../test/support/gateway/guarded-operation-dispatcher.spec-support';
describe('GuardedOperationDispatcher', () => {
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

    it('releases the Sandbox reservation when the hook before the send fails', async () => {
      const { dispatcher, outcomes, release } = fixture();
      const failure = new Error('ownership lost');

      await expect(
        dispatcher.dispatch('writing.task1.grade', input, {
          ...context({ sandbox: true }),
          onBeforeDownstreamSend: async () => {
            throw failure;
          },
        }),
      ).rejects.toBe(failure);

      expect(outcomes).toEqual(['not_dispatched']);
      expect(release).toHaveBeenCalledTimes(1);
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
});
