import { Counter } from '@prometheus-io/client';

import { registry } from '@/common/observability/metrics/metrics';

export type ApiKeyCacheFenceRefusalOutcome =
  | 'fill_refused'
  | 'stale_l1_hit_refused';

const FENCE_REFUSALS = new Counter({
  name: 'aihub_api_key_cache_fence_refusals_total',
  help: 'API-key cache fills and stale local hits refused by an invalidation tombstone, by outcome.',
  labelNames: ['outcome'],
  registers: [registry],
});

for (const outcome of ['fill_refused', 'stale_l1_hit_refused'] as const) {
  FENCE_REFUSALS.inc({ outcome }, 0);
}

/** Records a fenced cache fill refusal or a stale positive L1 hit refusal. */
export function recordApiKeyCacheFenceRefusal(
  outcome: ApiKeyCacheFenceRefusalOutcome,
): void {
  try {
    FENCE_REFUSALS.inc({ outcome });
  } catch {
    // Metrics must not change an authentication or invalidation decision.
  }
}

const LIVE_LOCAL_TOMBSTONE_EVICTIONS = new Counter({
  name: 'aihub_api_key_cache_local_tombstone_evictions_total',
  help: 'Unexpired local API-key invalidation tombstones evicted by the bounded map; each refuses fills that began before it.',
  registers: [registry],
});

LIVE_LOCAL_TOMBSTONE_EVICTIONS.inc(0);

/** Records that the bounded local map dropped a still-live revocation fence. */
export function recordLiveLocalTombstoneEviction(): void {
  try {
    LIVE_LOCAL_TOMBSTONE_EVICTIONS.inc();
  } catch {
    // Metrics must not change an authentication or invalidation decision.
  }
}
