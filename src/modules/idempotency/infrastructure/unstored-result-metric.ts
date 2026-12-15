import { Counter } from '@prometheus-io/client';

import { registry } from '@/common/observability/metrics/metrics';
import type { UnstoredResultReason } from '@/modules/idempotency/application/idempotency-storage-logger.port';

const UNSTORED_RESULT_REASONS: readonly UnstoredResultReason[] = [
  'foreground_retries_exhausted',
  'background_retries_exhausted',
  'mark_failed_failed',
];

const unstoredResultsTotal = new Counter({
  name: 'aihub_idempotency_unstored_results_total',
  help: 'Results the AI Service returned that completion storage gave up on, by reason (ADR-0256).',
  labelNames: ['reason'],
  registers: [registry],
});

for (const reason of UNSTORED_RESULT_REASONS) {
  unstoredResultsTotal.inc({ reason }, 0);
}

export function recordUnstoredResult(reason: UnstoredResultReason): void {
  try {
    unstoredResultsTotal.inc({ reason });
  } catch {
    // A metrics failure must not change the storage outcome.
  }
}
