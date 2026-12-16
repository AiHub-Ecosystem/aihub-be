import { Counter } from '@prometheus-io/client';

import { registry } from './registry';

const authLoginDelayedAttemptsTotal = new Counter({
  name: 'aihub_auth_login_delayed_attempts_total',
  help: 'Login attempts delayed by the attempted-email login budget (ADR-0268), with no email or address label.',
  registers: [registry],
});

export function recordAuthLoginDelayedAttempt(): void {
  try {
    authLoginDelayedAttemptsTotal.inc();
  } catch {
    // A metrics failure must not change the admission decision.
  }
}
