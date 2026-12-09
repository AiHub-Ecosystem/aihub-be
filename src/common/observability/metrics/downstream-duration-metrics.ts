import { Counter, Histogram } from '@prometheus-io/client';

import type { OperationId } from '@/catalog/operations/operation-id';

import { registry, secondsOf } from './registry';

const downstreamDuration = new Histogram({
  name: 'aihub_downstream_duration_seconds',
  help: 'Time spent waiting on the downstream AI service, in seconds.',
  labelNames: ['operation', 'transport'],
  buckets: [
    0.01, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60, 90, 120, 180, 300,
  ],
  registers: [registry],
});

const dispatchDeadlineMsRemaining = new Histogram({
  name: 'aihub_dispatch_deadline_ms_remaining',
  help: 'AIHUB work-deadline budget remaining immediately before downstream dispatch, in milliseconds.',
  labelNames: ['operation'],
  buckets: [
    1, 5, 10, 25, 50, 100, 250, 500, 1_000, 2_500, 5_000, 10_000, 30_000,
    60_000, 120_000, 125_000, 180_000, 300_000,
  ],
  registers: [registry],
});

const dispatchCancelledByDeadlineTotal = new Counter({
  name: 'aihub_dispatch_cancelled_by_deadline_total',
  help: 'In-flight downstream calls aborted by an AIHUB work deadline.',
  labelNames: ['operation'],
  registers: [registry],
});

// `downstream` is the adapter's fixed service name, never request input, so the
// label set stays at operations x AI Services (#845).
const downstreamCredentialFailuresTotal = new Counter({
  name: 'aihub_downstream_credential_failures_total',
  help: 'Downstream 401 or 403 answers: the AI Service rejected AIHUB credential.',
  labelNames: ['operation', 'downstream'],
  registers: [registry],
});

export function observeDispatchDeadlineMsRemaining(
  operation: OperationId,
  remainingMs: number,
): void {
  if (Number.isInteger(remainingMs) && remainingMs > 0) {
    dispatchDeadlineMsRemaining.observe({ operation }, remainingMs);
  }
}

export function recordDispatchCancelledByDeadline(
  operation: OperationId,
): void {
  dispatchCancelledByDeadlineTotal.inc({ operation });
}

export function recordDownstreamCredentialRejection(
  operation: OperationId,
  downstream: string,
): void {
  downstreamCredentialFailuresTotal.inc({ operation, downstream });
}

export function initializeWorkerDownstreamDuration(
  operation: OperationId,
): void {
  downstreamDuration.zero({ operation, transport: 'worker' });
}

export function recordDownstreamDuration(
  operation: string,
  downstreamMs: number,
  transport?: 'worker',
): void {
  const seconds = secondsOf(downstreamMs);
  if (seconds !== undefined) {
    downstreamDuration.observe(
      { operation, ...(transport === undefined ? {} : { transport }) },
      seconds,
    );
  }
}
