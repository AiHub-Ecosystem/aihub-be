import {
  context,
  fixture,
  input,
  rejection,
} from '../../../../../../test/support/gateway/guarded-operation-dispatcher.spec-support';
describe('GuardedOperationDispatcher', () => {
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
