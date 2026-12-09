import { Counter } from '@prometheus-io/client';

import { registry } from './registry';

const argon2QueueWaitsTotal = new Counter({
  name: 'aihub_argon2_queue_waits_total',
  help: 'Argon2 operations that waited for a per-process worker slot.',
  registers: [registry],
});

const argon2QueueRefusalsTotal = new Counter({
  name: 'aihub_argon2_queue_refusals_total',
  help: 'Argon2 operations refused after the bounded queue filled or timed out.',
  registers: [registry],
});

export function recordArgon2QueueWait(): void {
  argon2QueueWaitsTotal.inc();
}

export function recordArgon2QueueRefusal(): void {
  argon2QueueRefusalsTotal.inc();
}
