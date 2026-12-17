import { Counter } from '@prometheus-io/client';

import { registry } from '@/common/observability/metrics/metrics';

const fallbackFullTotal = new Counter({
  name: 'aihub_auth_rate_limit_fallback_full_total',
  help: 'Authentication rate-limit fallback keys refused because the bounded process-local table held only live counters (#860).',
  registers: [registry],
});

// A zero sample makes the first full table visible after a process restart.
fallbackFullTotal.inc(0);

export function recordAuthRateLimitFallbackFull(): void {
  try {
    fallbackFullTotal.inc();
  } catch {
    // An observability failure must not change the admission decision.
  }
}
