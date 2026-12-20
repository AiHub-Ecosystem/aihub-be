import { Counter, Gauge } from '@prometheus-io/client';

import { registry } from '@/common/observability/metrics/metrics';

export type ConcurrencyCleanupOutcome =
  | 'removed'
  | 'stale_window_expired'
  | 'shutdown_cancelled'
  | 'backlog_full'
  | 'retry_failed';

const pending = new Gauge({
  name: 'aihub_gateway_concurrency_cleanup_pending',
  help: 'Ambiguous concurrency leases awaiting removal in this process.',
  registers: [registry],
});
pending.set(0);

const outcomes = new Counter({
  name: 'aihub_gateway_concurrency_cleanup_outcomes_total',
  help: 'Outcomes of ambiguous concurrency lease cleanup.',
  labelNames: ['outcome'],
  registers: [registry],
});

for (const outcome of [
  'removed',
  'stale_window_expired',
  'shutdown_cancelled',
  'backlog_full',
  'retry_failed',
] as const) {
  outcomes.inc({ outcome }, 0);
}

export function setConcurrencyCleanupPending(count: number): void {
  try {
    pending.set(count);
  } catch {
    // An observability failure must not change lease cleanup.
  }
}

export function recordConcurrencyCleanupOutcome(
  outcome: ConcurrencyCleanupOutcome,
): void {
  try {
    outcomes.inc({ outcome });
  } catch {
    // Same: a failed metric write must not stop recovery.
  }
}

export async function readConcurrencyCleanupMetrics(): Promise<{
  readonly pending: number;
  readonly outcomes: Readonly<Record<ConcurrencyCleanupOutcome, number>>;
}> {
  const exposition = await registry.metrics();
  const values = Object.fromEntries(
    exposition
      .split('\n')
      .filter((line) =>
        line.startsWith('aihub_gateway_concurrency_cleanup_outcomes_total{'),
      )
      .map((line) => [
        line.slice(line.indexOf('outcome="') + 9, line.indexOf('"}')),
        Number(line.slice(line.lastIndexOf(' ') + 1)),
      ]),
  );
  const pendingLine = exposition
    .split('\n')
    .find((line) =>
      line.startsWith('aihub_gateway_concurrency_cleanup_pending '),
    );
  return {
    pending:
      pendingLine === undefined
        ? 0
        : Number(pendingLine.slice(pendingLine.lastIndexOf(' ') + 1)),
    outcomes: {
      removed: values['removed'] ?? 0,
      stale_window_expired: values['stale_window_expired'] ?? 0,
      shutdown_cancelled: values['shutdown_cancelled'] ?? 0,
      backlog_full: values['backlog_full'] ?? 0,
      retry_failed: values['retry_failed'] ?? 0,
    },
  };
}
