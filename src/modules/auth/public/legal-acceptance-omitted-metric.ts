import { Counter } from '@prometheus-io/client';

import { registry } from '@/common/observability/metrics/metrics';

export type LegalAcceptanceOmissionRoute =
  | 'auth_register'
  | 'organizations_create';

const routes: readonly LegalAcceptanceOmissionRoute[] = [
  'auth_register',
  'organizations_create',
];

const omittedTotal = new Counter({
  name: 'aihub_legal_acceptance_omitted_total',
  help: 'Requests that omitted optional legal acceptance at registration or organization creation.',
  labelNames: ['route'],
  registers: [registry],
});

for (const route of routes) omittedTotal.inc({ route }, 0);

export function recordLegalAcceptanceOmitted(
  route: LegalAcceptanceOmissionRoute,
): void {
  try {
    omittedTotal.inc({ route });
  } catch {
    // Metrics must not change the request outcome.
  }
}
