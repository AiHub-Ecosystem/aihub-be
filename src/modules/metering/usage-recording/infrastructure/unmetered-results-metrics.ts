import { Gauge } from '@prometheus-io/client';

import { registry } from '@/common/observability/metrics/metrics';

export type UnmeteredResultReason =
  | 'closed_month'
  | 'write_failed_after_1h'
  | 'expiring_without_usage';

export interface UnmeteredResultSample {
  readonly reason: UnmeteredResultReason;
  readonly count: number;
}

type UnmeteredResultsSource = () => Promise<readonly UnmeteredResultSample[]>;

let unmeteredResultsSource: UnmeteredResultsSource | undefined;
let pendingUnmeteredResultsRead: Promise<void> | undefined;

async function readUnmeteredResults(): Promise<void> {
  const source = unmeteredResultsSource;
  if (source === undefined) {
    unmeteredResults.reset();
    return Promise.resolve();
  }
  pendingUnmeteredResultsRead ??= (async () => {
    try {
      const samples = await source();
      unmeteredResults.reset();
      for (const sample of samples) {
        unmeteredResults.set({ reason: sample.reason }, sample.count);
      }
    } catch {
      unmeteredResults.reset();
    } finally {
      pendingUnmeteredResultsRead = undefined;
    }
  })();
  return pendingUnmeteredResultsRead;
}

const unmeteredResults = new Gauge({
  name: 'aihub_unmetered_results',
  help: 'Stored results whose original Metering record is missing and cannot be recovered, by reason.',
  labelNames: ['reason'],
  registers: [registry],
  collect: readUnmeteredResults,
});

export function setUnmeteredResultsSource(
  source: UnmeteredResultsSource | undefined,
): void {
  unmeteredResultsSource = source;
  if (source === undefined) {
    unmeteredResults.reset();
  }
}
