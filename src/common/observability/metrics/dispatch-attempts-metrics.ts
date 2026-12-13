import { Gauge } from '@prometheus-io/client';

import type { OperationId } from '@/catalog/operations/operation-id';

import { registry } from './registry';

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

async function readDispatchAttemptUnresolved(): Promise<void> {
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
