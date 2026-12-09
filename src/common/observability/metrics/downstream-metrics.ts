import { Counter, Gauge, Histogram } from '@prometheus-io/client';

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

export interface DownstreamPoolQueuedSample {
  readonly origin: string;
  readonly queued: number;
}

type DownstreamPoolQueuedSource = () => readonly DownstreamPoolQueuedSample[];

let downstreamPoolQueuedSource: DownstreamPoolQueuedSource | undefined;

function readDownstreamPoolQueued(gauge: Gauge<'origin'>): void {
  gauge.reset();
  try {
    for (const sample of downstreamPoolQueuedSource?.() ?? []) {
      gauge.set({ origin: sample.origin }, sample.queued);
    }
  } catch {
    gauge.reset();
  }
}

const downstreamPoolQueued = new Gauge({
  name: 'aihub_downstream_pool_queued',
  help: 'Requests queued in each configured downstream HTTP connection pool.',
  labelNames: ['origin'],
  registers: [registry],
  collect() {
    readDownstreamPoolQueued(this);
  },
});

export function setDownstreamPoolQueuedSource(
  source: DownstreamPoolQueuedSource | undefined,
): void {
  downstreamPoolQueuedSource = source;
  if (source === undefined) {
    downstreamPoolQueued.reset();
  }
}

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

export interface DispatchAttemptUnresolvedSample {
  readonly operation: OperationId | 'other';
  readonly count: number;
}

type DispatchAttemptUnresolvedSource = () => Promise<
  readonly DispatchAttemptUnresolvedSample[]
>;

let dispatchAttemptUnresolvedSource:
  | DispatchAttemptUnresolvedSource
  | undefined;
let pendingDispatchAttemptRead: Promise<void> | undefined;

function readDispatchAttemptUnresolved(): Promise<void> {
  const source = dispatchAttemptUnresolvedSource;
  if (source === undefined) {
    dispatchAttemptsUnresolved.reset();
    return Promise.resolve();
  }
  pendingDispatchAttemptRead ??= (async () => {
    try {
      const samples = await source();
      dispatchAttemptsUnresolved.reset();
      for (const sample of samples) {
        dispatchAttemptsUnresolved.set(
          { operation: sample.operation },
          sample.count,
        );
      }
    } catch {
      dispatchAttemptsUnresolved.reset();
    } finally {
      pendingDispatchAttemptRead = undefined;
    }
  })();
  return pendingDispatchAttemptRead;
}

const dispatchAttemptsUnresolved = new Gauge({
  name: 'aihub_dispatch_attempts_unresolved',
  help: 'AI Service dispatch attempts past their deadline without final dispatch evidence.',
  labelNames: ['operation'],
  registers: [registry],
  collect: readDispatchAttemptUnresolved,
});

export function setDispatchAttemptUnresolvedSource(
  source: DispatchAttemptUnresolvedSource | undefined,
): void {
  dispatchAttemptUnresolvedSource = source;
  if (source === undefined) {
    dispatchAttemptsUnresolved.reset();
  }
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
