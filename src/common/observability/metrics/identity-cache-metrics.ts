import { Counter } from '@prometheus-io/client';

import { registry } from './registry';

const jwksRefreshFailuresTotal = new Counter({
  name: 'aihub_jwks_refresh_failures_total',
  help: 'Organization JWKS refresh attempts that failed.',
  registers: [registry],
});

export type JwksRotationReloadOutcome = 'forced' | 'cooldown';

const jwksRotationReloadsTotal = new Counter({
  name: 'aihub_jwks_rotation_reloads_total',
  help: 'User assertion JWKS rotation reload reservations, by cooldown outcome.',
  labelNames: ['outcome'],
  registers: [registry],
});

for (const outcome of ['forced', 'cooldown'] as const) {
  jwksRotationReloadsTotal.inc({ outcome }, 0);
}

// ADR-0255 section 8/13: a process-wide resolver ceiling refusal is not a
// customer's broken JWKS endpoint, so it has its own bounded kind with no
// Organization, kid, URL or credential label.
const jwksResolverFullTotal = new Counter({
  name: 'aihub_jwks_resolver_full_total',
  help: 'JWKS resolutions that hit the process-wide resolver ceiling.',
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

export function recordJwksRotationReload(
  outcome: JwksRotationReloadOutcome,
): void {
  try {
    jwksRotationReloadsTotal.inc({ outcome });
  } catch {
    // Metrics must not change an assertion decision.
  }
}

export function recordJwksResolverFull(): void {
  try {
    jwksResolverFullTotal.inc();
  } catch {
    // Metrics must not change an assertion decision.
  }
}

export function recordIdentityCacheCoalescedWait(
  kind: IdentityCacheKind,
): void {
  identityCacheCoalescedWaitsTotal.inc({ kind });
}
