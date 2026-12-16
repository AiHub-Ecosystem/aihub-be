import { Counter } from '@prometheus-io/client';

import { registry } from '@/common/observability/metrics/metrics';

const AMBIGUOUS = new Counter({
  name: 'aihub_api_key_lookup_budget_ambiguous_total',
  help: 'Uncached API-key lookup spends whose Redis outcome could not be determined (#2297).',
  registers: [registry],
});

AMBIGUOUS.inc(0);

/** Records one lookup spend refused fail-closed because Redis may already have spent it. */
export function recordApiKeyLookupBudgetAmbiguous(): void {
  try {
    AMBIGUOUS.inc();
  } catch {
    // Metrics must not change an authentication decision.
  }
}
