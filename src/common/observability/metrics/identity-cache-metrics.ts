import { Counter } from '@prometheus-io/client';

import { registry } from './registry';

const jwksRefreshFailuresTotal = new Counter({
  name: 'aihub_jwks_refresh_failures_total',
  help: 'Organization JWKS refresh attempts that failed.',
  registers: [registry],
});

const identityCacheCoalescedWaitsTotal = new Counter({
  name: 'aihub_identity_cache_coalesced_waits_total',
  help: 'Identity cache requests that joined in-flight work by cache kind.',
  labelNames: ['kind'],
  registers: [registry],
});

export type IdentityCacheKind = 'api_key' | 'jwks';

export function recordJwksRefreshFailure(): void {
  jwksRefreshFailuresTotal.inc();
}

export function recordIdentityCacheCoalescedWait(
  kind: IdentityCacheKind,
): void {
  identityCacheCoalescedWaitsTotal.inc({ kind });
}
