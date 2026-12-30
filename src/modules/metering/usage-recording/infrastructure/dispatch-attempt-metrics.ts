import { performance } from 'node:perf_hooks';

import { Gauge } from '@prometheus-io/client';

import type { OperationId } from '@/catalog/operations/operation-id';

import { recordMetricsCollectorRun } from '@/common/observability/metrics/collector-metrics';
import { registerMetricsRefresh } from '@/common/observability/metrics/metrics-refresh';
import { registry } from '@/common/observability/metrics/registry';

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
const DISPATCH_ATTEMPT_COLLECTION_DEADLINE_MS = 9_000;

interface PendingDispatchAttemptRead {
  readonly source: DispatchAttemptUnresolvedSource;
  read: Promise<void>;
  timedOut: boolean;
}

let pendingDispatchAttemptRead: PendingDispatchAttemptRead | undefined;

export async function refreshDispatchAttemptUnresolved(): Promise<void> {
  const source = dispatchAttemptUnresolvedSource;
  if (source === undefined) {
    dispatchAttemptsUnresolved.reset();
    return Promise.resolve();
  }
  const pending =
    pendingDispatchAttemptRead ?? startDispatchAttemptRead(source);
  if (pending.timedOut) return;

  // Keep timed-out reads singleflight until the bounded runtime query settles.
  const startedAt = performance.now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const completed = await Promise.race([
    pending.read.then(() => true),
    new Promise<boolean>((resolve) => {
      timer = setTimeout(
        () => resolve(false),
        DISPATCH_ATTEMPT_COLLECTION_DEADLINE_MS,
      );
    }),
  ]);
  if (timer !== undefined) clearTimeout(timer);
  if (completed || !markDispatchAttemptReadTimedOut(pending)) return;

  dispatchAttemptsUnresolved.reset();
  recordMetricsCollectorRun(
    'dispatch_attempts',
    'timeout',
    performance.now() - startedAt,
  );
}

function markDispatchAttemptReadTimedOut(
  pending: PendingDispatchAttemptRead,
): boolean {
  if (pending.timedOut) return false;
  pending.timedOut = true;
  return true;
}

function startDispatchAttemptRead(
  source: DispatchAttemptUnresolvedSource,
): PendingDispatchAttemptRead {
  const startedAt = performance.now();
  const pending: PendingDispatchAttemptRead = {
    source,
    read: Promise.resolve(),
    timedOut: false,
  };
  pendingDispatchAttemptRead = pending;
  pending.read = Promise.resolve()
    .then(source)
    .then(
      (samples) => {
        if (pending.timedOut || dispatchAttemptUnresolvedSource !== source) {
          return undefined;
        }
        try {
          dispatchAttemptsUnresolved.reset();
          for (const sample of samples) {
            dispatchAttemptsUnresolved.set(
              { operation: sample.operation },
              sample.count,
            );
          }
          recordMetricsCollectorRun(
            'dispatch_attempts',
            'success',
            performance.now() - startedAt,
          );
        } catch {
          dispatchAttemptsUnresolved.reset();
          recordMetricsCollectorRun(
            'dispatch_attempts',
            'failure',
            performance.now() - startedAt,
          );
        }
        return undefined;
      },
      () => {
        if (pending.timedOut) return undefined;
        if (dispatchAttemptUnresolvedSource === source) {
          dispatchAttemptsUnresolved.reset();
        }
        recordMetricsCollectorRun(
          'dispatch_attempts',
          'failure',
          performance.now() - startedAt,
        );
        return undefined;
      },
    )
    .finally(() => {
      if (pendingDispatchAttemptRead === pending) {
        pendingDispatchAttemptRead = undefined;
      }
    });
  return pending;
}

const dispatchAttemptsUnresolved = new Gauge({
  name: 'aihub_dispatch_attempts_unresolved',
  help: 'AI Service dispatch attempts past their deadline without final dispatch evidence.',
  labelNames: ['operation'],
  registers: [registry],
});

export function setDispatchAttemptUnresolvedSource(
  source: DispatchAttemptUnresolvedSource | undefined,
): void {
  dispatchAttemptUnresolvedSource = source;
  if (source === undefined) {
    dispatchAttemptsUnresolved.reset();
  }
}

registerMetricsRefresh(refreshDispatchAttemptUnresolved);
