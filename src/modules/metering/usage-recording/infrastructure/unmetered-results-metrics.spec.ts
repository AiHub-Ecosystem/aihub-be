import { getMetrics } from '@/common/observability/metrics/metrics';
import { sample } from '../../../../../test/support/metrics/metric-sample';
import { setUnmeteredResultsSource } from './unmetered-results-metrics';

describe('unmetered result metrics (#510)', () => {
  afterEach(() => {
    setUnmeteredResultsSource(undefined);
  });

  it('reads unrecoverable counts at scrape time by reason', async () => {
    setUnmeteredResultsSource(async () => [
      { reason: 'closed_month', count: 2 },
      { reason: 'write_failed_after_1h', count: 0 },
      { reason: 'expiring_without_usage', count: 1 },
    ]);

    expect(
      await sample('aihub_unmetered_results', { reason: 'closed_month' }),
    ).toBe('2');
    expect(
      await sample('aihub_unmetered_results', {
        reason: 'expiring_without_usage',
      }),
    ).toBe('1');
  });

  it('drops prior series when the counts cannot be read', async () => {
    setUnmeteredResultsSource(async () => [
      { reason: 'closed_month', count: 2 },
    ]);
    expect(
      await sample('aihub_unmetered_results', { reason: 'closed_month' }),
    ).toBe('2');

    setUnmeteredResultsSource(async () => {
      throw new Error('database unavailable');
    });
    expect(await getMetrics()).not.toContain('aihub_unmetered_results{');
  });
});
