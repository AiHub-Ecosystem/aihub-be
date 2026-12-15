import { getMetrics } from '@/common/observability/metrics/metrics';
import { recordUnstoredResult } from './unstored-result-metric';

describe('aihub_idempotency_unstored_results_total', () => {
  it('exposes exactly the three bounded reasons and increments each once (#498)', async () => {
    const reasons = [
      'foreground_retries_exhausted',
      'background_retries_exhausted',
      'mark_failed_failed',
    ] as const;

    for (const reason of reasons) recordUnstoredResult(reason);

    const samples = (await getMetrics())
      .split('\n')
      .filter((line) =>
        line.startsWith('aihub_idempotency_unstored_results_total{'),
      );
    expect(samples).toEqual(
      reasons.map(
        (reason) =>
          `aihub_idempotency_unstored_results_total{reason="${reason}"} 1`,
      ),
    );
  });
});
