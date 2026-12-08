import { Counter } from '@prometheus-io/client';

import { internalError } from '@/common/errors/app-error';
import { registry } from '@/common/observability/metrics/metrics';
import {
  AUTH_SECURITY_EVENT_NAMES,
  type MfaSeedFailureKind,
} from '@/modules/auth/shared/application/auth-security-event.port';

const eventNames = new Set<string>(AUTH_SECURITY_EVENT_NAMES);

const authSecurityEvents = new Counter({
  name: 'aihub_auth_security_events_total',
  help: 'Auth security events, labelled only by a fixed event name.',
  labelNames: ['event'],
  registers: [registry],
});

const mfaSeedFailures = new Counter({
  name: 'aihub_auth_mfa_seed_failures_total',
  help: 'Unreadable MFA seeds by bounded key ID and failure kind.',
  labelNames: ['key_id', 'failure_kind'],
  registers: [registry],
});
const observedMfaKeyIds = new Set<string>();

export function incrementMfaSeedFailure(
  keyId: string,
  failureKind: MfaSeedFailureKind,
): void {
  let label = keyId;
  if (!observedMfaKeyIds.has(keyId)) {
    if (observedMfaKeyIds.size < 32) observedMfaKeyIds.add(keyId);
    else label = '_other';
  }
  mfaSeedFailures.inc({ key_id: label, failure_kind: failureKind });
}

for (const event of AUTH_SECURITY_EVENT_NAMES) {
  authSecurityEvents.inc({ event }, 0);
}

/** Increments one bounded Auth security-event series. */
export function incrementAuthSecurityEvent(event: string): void {
  if (!eventNames.has(event)) {
    throw internalError('unmapped Auth security event');
  }
  authSecurityEvents.inc({ event });
}
