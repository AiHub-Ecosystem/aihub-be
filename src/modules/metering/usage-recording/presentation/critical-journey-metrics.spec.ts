import { sample } from '../../../../../test/support/metrics/metric-sample';
import { recordCriticalJourneyMetrics } from './critical-journey-metrics';

async function metricNumber(
  name: string,
  labels: Record<string, string>,
): Promise<number> {
  return Number((await sample(name, labels)) ?? 0);
}

describe('critical journey metrics', () => {
  it('records a bounded journey and gateway overhead without downstream wait', async () => {
    const countBefore = await metricNumber(
      'aihub_critical_journey_requests_total',
      { journey: 'graded_request', outcome: 'success' },
    );
    const overheadCountBefore = await metricNumber(
      'aihub_gateway_overhead_duration_seconds_count',
      { journey: 'graded_request' },
    );
    const overheadSumBefore = await metricNumber(
      'aihub_gateway_overhead_duration_seconds_sum',
      { journey: 'graded_request' },
    );

    recordCriticalJourneyMetrics({
      outcome: 'success',
      totalMs: 840,
      downstreamMs: 810,
      criticalJourney: 'graded_request',
    });

    expect(
      await metricNumber('aihub_critical_journey_requests_total', {
        journey: 'graded_request',
        outcome: 'success',
      }),
    ).toBe(countBefore + 1);
    expect(
      await metricNumber('aihub_gateway_overhead_duration_seconds_count', {
        journey: 'graded_request',
      }),
    ).toBe(overheadCountBefore + 1);
    expect(
      (await metricNumber('aihub_gateway_overhead_duration_seconds_sum', {
        journey: 'graded_request',
      })) - overheadSumBefore,
    ).toBeCloseTo(0.03);
  });

  it('skips gateway overhead for a downstream_error without a recorded wait', async () => {
    const countBefore = await metricNumber(
      'aihub_critical_journey_requests_total',
      { journey: 'graded_request', outcome: 'downstream_error' },
    );
    const overheadCountBefore = await metricNumber(
      'aihub_gateway_overhead_duration_seconds_count',
      { journey: 'graded_request' },
    );
    const overheadSumBefore = await metricNumber(
      'aihub_gateway_overhead_duration_seconds_sum',
      { journey: 'graded_request' },
    );

    recordCriticalJourneyMetrics({
      outcome: 'downstream_error',
      totalMs: 45_000,
      criticalJourney: 'graded_request',
    });

    expect(
      await metricNumber('aihub_critical_journey_requests_total', {
        journey: 'graded_request',
        outcome: 'downstream_error',
      }),
    ).toBe(countBefore + 1);
    expect(
      await metricNumber('aihub_gateway_overhead_duration_seconds_count', {
        journey: 'graded_request',
      }),
    ).toBe(overheadCountBefore);
    expect(
      await metricNumber('aihub_gateway_overhead_duration_seconds_sum', {
        journey: 'graded_request',
      }),
    ).toBe(overheadSumBefore);
  });

  it('records gateway overhead for a downstream_error with a recorded wait', async () => {
    const countBefore = await metricNumber(
      'aihub_critical_journey_requests_total',
      { journey: 'graded_request', outcome: 'downstream_error' },
    );
    const overheadCountBefore = await metricNumber(
      'aihub_gateway_overhead_duration_seconds_count',
      { journey: 'graded_request' },
    );
    const overheadSumBefore = await metricNumber(
      'aihub_gateway_overhead_duration_seconds_sum',
      { journey: 'graded_request' },
    );

    recordCriticalJourneyMetrics({
      outcome: 'downstream_error',
      totalMs: 840,
      downstreamMs: 810,
      criticalJourney: 'graded_request',
    });

    expect(
      await metricNumber('aihub_critical_journey_requests_total', {
        journey: 'graded_request',
        outcome: 'downstream_error',
      }),
    ).toBe(countBefore + 1);
    expect(
      await metricNumber('aihub_gateway_overhead_duration_seconds_count', {
        journey: 'graded_request',
      }),
    ).toBe(overheadCountBefore + 1);
    expect(
      (await metricNumber('aihub_gateway_overhead_duration_seconds_sum', {
        journey: 'graded_request',
      })) - overheadSumBefore,
    ).toBeCloseTo(0.03);
  });

  it('clamps overhead at zero when millisecond rounding exceeds total time', async () => {
    recordCriticalJourneyMetrics({
      outcome: 'success',
      totalMs: 10,
      downstreamMs: 11,
      criticalJourney: 'authentication',
    });

    expect(
      await metricNumber('aihub_gateway_overhead_duration_seconds_sum', {
        journey: 'authentication',
      }),
    ).toBe(0);
  });
});
