import { Counter } from '@prometheus-io/client';

import { registry } from '@/common/observability/metrics/metrics';
import type { SandboxTrialRefusal } from '@/modules/identity/sandbox-trial/application/issue-sandbox-trial';

const outcomes = new Counter({
  name: 'aihub_sandbox_trial_issuance_total',
  help: 'Sandbox trial key issuance by outcome.',
  labelNames: ['outcome'],
  registers: [registry],
});

export function recordSandboxTrialIssuance(
  outcome:
    | SandboxTrialRefusal
    | 'issued'
    | 'invalid_client'
    | 'store_unavailable'
    | 'visitor_ip_missing',
): void {
  try {
    outcomes.inc({ outcome });
  } catch {
    // Recording a metric cannot undo a committed grant.
  }
}
