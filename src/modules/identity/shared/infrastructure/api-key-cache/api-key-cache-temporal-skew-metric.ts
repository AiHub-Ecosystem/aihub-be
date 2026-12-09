import { Counter } from '@prometheus-io/client';

import { registry } from '@/common/observability/metrics/metrics';

export type ApiKeyCacheTemporalSkewOutcome = 'wall_ahead' | 'wall_behind';

const TEMPORAL_SKEW = new Counter({
  name: 'aihub_api_key_cache_temporal_skew_total',
  help: 'Redis-backed API-key entries whose wall-derived remaining lifetime differed from PTTL by over one second, by outcome.',
  labelNames: ['outcome'],
  registers: [registry],
});

for (const outcome of ['wall_ahead', 'wall_behind'] as const) {
  TEMPORAL_SKEW.inc({ outcome }, 0);
}

/** Records wall-clock disagreement with Redis PTTL; carries no key or Organization label. */
export function recordApiKeyCacheTemporalSkew(
  outcome: ApiKeyCacheTemporalSkewOutcome,
): void {
  try {
    TEMPORAL_SKEW.inc({ outcome });
  } catch {
    // Metrics must not change an authentication decision.
  }
}
