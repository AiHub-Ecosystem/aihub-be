import {
  context,
  fixture,
  input,
  rejection,
} from '../../../../../../test/support/gateway/guarded-operation-dispatcher.spec-support';

describe('GuardedOperationDispatcher process pressure', () => {
  it('refuses before reserving or beginning an attempt', async () => {
    const refusals: string[] = [];
    const { dispatcher, reserve, beginAttempt, transport } = fixture({
      pressure: { hasActiveSignal: () => true },
      recordRefusal: (kind, tier) => refusals.push(`${kind}:${tier}`),
    });

    const error = await rejection(
      dispatcher.dispatch('writing.task1.grade', input, context()),
    );

    expect(error.code).toBe('SERVICE_OVERLOADED');
    expect(error.retryable).toBe(true);
    expect(error.retryAfterMs).toBeGreaterThan(0);
    expect(reserve).not.toHaveBeenCalled();
    expect(beginAttempt).not.toHaveBeenCalled();
    expect(transport.calls).toHaveLength(0);
    expect(refusals).toEqual(['process_pressure:best-effort']);
  });
});
