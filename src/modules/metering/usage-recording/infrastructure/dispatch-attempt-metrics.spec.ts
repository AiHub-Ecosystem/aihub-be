import { sample } from '../../../../../test/support/metrics/metric-sample';

import { getMetrics } from '@/common/observability/metrics/metrics';
import { setDispatchAttemptUnresolvedSource } from './dispatch-attempt-metrics';

const GRADE = 'writing.task1.grade';

describe('unresolved dispatch-attempt metrics', () => {
  afterEach(() => {
    setDispatchAttemptUnresolvedSource(undefined);
  });

  it('reads durable unresolved counts at scrape time by operation', async () => {
    let reads = 0;
    setDispatchAttemptUnresolvedSource(async () => {
      reads += 1;
      return [{ operation: GRADE, count: 2 }];
    });

    expect(
      await sample('aihub_dispatch_attempts_unresolved', {
        operation: GRADE,
      }),
    ).toBe('2');
    expect(reads).toBe(1);
  });

  it('drops prior series when durable evidence cannot be read', async () => {
    let healthy = true;
    setDispatchAttemptUnresolvedSource(async () => {
      if (!healthy) throw new Error('database unavailable');
      return [{ operation: GRADE, count: 2 }];
    });
    expect(
      await sample('aihub_dispatch_attempts_unresolved', {
        operation: GRADE,
      }),
    ).toBe('2');
    const failuresBefore = Number(
      (await sample('aihub_metrics_collector_runs_total', {
        collector: 'dispatch_attempts',
        outcome: 'failure',
      })) ?? 0,
    );

    healthy = false;

    const failedPayload = await getMetrics();
    expect(failedPayload).not.toContain('aihub_dispatch_attempts_unresolved{');
    expect(failedPayload).toContain(
      `aihub_metrics_collector_runs_total{collector="dispatch_attempts",outcome="failure"} ${failuresBefore + 1}`,
    );
    healthy = true;
    expect(
      await sample('aihub_dispatch_attempts_unresolved', {
        operation: GRADE,
      }),
    ).toBe('2');
  });

  it('times out one durable read, discards late data, then recovers', async () => {
    jest.useFakeTimers();
    const timeoutsBefore = Number(
      (await sample('aihub_metrics_collector_runs_total', {
        collector: 'dispatch_attempts',
        outcome: 'timeout',
      })) ?? 0,
    );
    let finishFirst: (
      value: readonly {
        readonly operation: typeof GRADE;
        readonly count: number;
      }[],
    ) => void = () => undefined;
    let reads = 0;
    setDispatchAttemptUnresolvedSource(async () => {
      reads += 1;
      if (reads === 1) {
        return new Promise((resolve) => {
          finishFirst = resolve;
        });
      }
      return [{ operation: GRADE, count: 3 }];
    });

    const firstScrape = getMetrics();
    const overlappingScrape = getMetrics();
    try {
      await jest.advanceTimersByTimeAsync(9_000);
      const [firstPayload, overlappingPayload] = await Promise.all([
        firstScrape,
        overlappingScrape,
      ]);
      expect(reads).toBe(1);
      expect(firstPayload).not.toContain('aihub_dispatch_attempts_unresolved{');
      expect(overlappingPayload).not.toContain(
        'aihub_dispatch_attempts_unresolved{',
      );
      expect(firstPayload).toContain(
        `aihub_metrics_collector_runs_total{collector="dispatch_attempts",outcome="timeout"} ${timeoutsBefore + 1}`,
      );
      expect(overlappingPayload).toContain(
        `aihub_metrics_collector_runs_total{collector="dispatch_attempts",outcome="timeout"} ${timeoutsBefore + 1}`,
      );

      finishFirst([{ operation: GRADE, count: 99 }]);
      await jest.advanceTimersByTimeAsync(0);
      const recoveredPayload = await getMetrics();
      expect(reads).toBe(2);
      expect(recoveredPayload).toContain(
        'aihub_dispatch_attempts_unresolved{operation="writing.task1.grade"} 3',
      );
      expect(recoveredPayload).not.toContain(
        'aihub_dispatch_attempts_unresolved{operation="writing.task1.grade"} 99',
      );
    } finally {
      finishFirst([]);
      jest.useRealTimers();
    }
  });

  it('does not count a late rejection as a second collector failure', async () => {
    jest.useFakeTimers();
    const failuresBefore = Number(
      (await sample('aihub_metrics_collector_runs_total', {
        collector: 'dispatch_attempts',
        outcome: 'failure',
      })) ?? 0,
    );
    let rejectFirst: (error: Error) => void = () => undefined;
    let reads = 0;
    setDispatchAttemptUnresolvedSource(async () => {
      reads += 1;
      if (reads === 1) {
        return new Promise((_, reject) => {
          rejectFirst = reject;
        });
      }
      return [{ operation: GRADE, count: 4 }];
    });

    const timedOutScrape = getMetrics();
    try {
      await jest.advanceTimersByTimeAsync(9_000);
      const timeoutPayload = await timedOutScrape;
      expect(timeoutPayload).toContain(
        `aihub_metrics_collector_runs_total{collector="dispatch_attempts",outcome="timeout"}`,
      );

      rejectFirst(new Error('late database failure'));
      await jest.advanceTimersByTimeAsync(0);
      const recoveredPayload = await getMetrics();
      expect(reads).toBe(2);
      expect(recoveredPayload).toContain(
        `aihub_metrics_collector_runs_total{collector="dispatch_attempts",outcome="failure"} ${failuresBefore}`,
      );
      expect(recoveredPayload).toContain(
        'aihub_dispatch_attempts_unresolved{operation="writing.task1.grade"} 4',
      );
    } finally {
      rejectFirst(new Error('cleanup failure'));
      jest.useRealTimers();
    }
  });
});
