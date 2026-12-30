import { Counter, Histogram } from '@prometheus-io/client';

import { registry } from './registry';

export type MetricsCollector =
  | 'postgres_pool'
  | 'downstream_pool'
  | 'dispatch_attempts';

export type MetricsCollectorOutcome = 'success' | 'failure' | 'timeout';

const runs = new Counter({
  name: 'aihub_metrics_collector_runs_total',
  help: 'Metrics collector runs by collector and outcome.',
  labelNames: ['collector', 'outcome'],
  registers: [registry],
});

for (const collector of [
  'postgres_pool',
  'downstream_pool',
  'dispatch_attempts',
] as const) {
  for (const outcome of ['success', 'failure', 'timeout'] as const) {
    runs.inc({ collector, outcome }, 0);
  }
}

const duration = new Histogram({
  name: 'aihub_metrics_collector_duration_seconds',
  help: 'Metrics collector duration by collector and outcome.',
  labelNames: ['collector', 'outcome'],
  buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2, 5, 9],
  registers: [registry],
});

export function recordMetricsCollectorRun(
  collector: MetricsCollector,
  outcome: MetricsCollectorOutcome,
  durationMs: number,
): void {
  const labels = { collector, outcome };
  runs.inc(labels);
  duration.observe(
    labels,
    Number.isFinite(durationMs) ? Math.max(0, durationMs) / 1_000 : 0,
  );
}
