import { Counter, Histogram } from '@prometheus-io/client';

import {
  OPERATION_IDS,
  type OperationId,
} from '@/catalog/operations/operation-id';
import {
  initializeWorkerDownstreamDuration,
  recordDownstreamDuration,
  registry,
} from '@/common/observability/metrics/metrics';
import type {
  AiServiceDispatchAttempt,
  MeteringTelemetryPort,
  MeteringWriteOutcome,
} from '@/modules/metering/usage-recording/application/ports/metering-telemetry.port';

const writeDuration = new Histogram({
  name: 'aihub_metering_write_duration_seconds',
  help: 'Time spent waiting on the Metering write per request.',
  labelNames: ['outcome'],
  buckets: [0.002, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5],
  registers: [registry],
});

const writeFailures = new Counter({
  name: 'aihub_metering_write_failed_total',
  help: 'Metering writes that did not complete, by reason.',
  labelNames: ['reason'],
  registers: [registry],
});
// Present at zero from boot, so increase() sees the first lost write (#646).
for (const reason of ['error', 'timeout'] as const) {
  writeFailures.inc({ reason }, 0);
}

const workerDispatchAttempts = new Counter({
  name: 'aihub_worker_dispatch_attempts_total',
  help: 'AI Service dispatch attempts by workers, as observed by AIHUB.',
  labelNames: ['operation', 'outcome'],
  registers: [registry],
});

const workerOperation = 'speaking.v2.question-grading';
for (const outcome of ['success', 'downstream_error'] as const) {
  workerDispatchAttempts.inc({ operation: workerOperation, outcome }, 0);
}
initializeWorkerDownstreamDuration(workerOperation);

const billedUndelivered = new Counter({
  name: 'aihub_billed_undelivered_total',
  help: 'Billed requests whose response was never fully sent, by operation (ADR-0258).',
  labelNames: ['operation'],
  registers: [registry],
});

const billedUndeliveredWriteFailures = new Counter({
  name: 'aihub_billed_undelivered_write_failed_total',
  help: 'Undelivered-response writes that did not complete; those requests count as delivered.',
  labelNames: ['operation'],
  registers: [registry],
});

// Bounded catalog labels, present at zero from boot so the family is on
// /metrics even before the first undelivered response.
for (const operation of OPERATION_IDS) {
  billedUndelivered.inc({ operation }, 0);
}

export class PrometheusMeteringTelemetryAdapter
  implements MeteringTelemetryPort
{
  recordWorkerDispatch(attempt: AiServiceDispatchAttempt): void {
    const { operation, outcome, downstreamMs } = attempt;
    try {
      workerDispatchAttempts.inc({ operation, outcome });
      recordDownstreamDuration(operation, downstreamMs, 'worker');
    } catch {
      // Metrics must never affect dispatch or job settlement.
    }
  }

  writeDurationSeconds(outcome: MeteringWriteOutcome, seconds: number): void {
    try {
      writeDuration.observe({ outcome }, seconds);
    } catch {
      // Metrics must never affect a completed customer response.
    }
  }

  writeFailed(reason: Exclude<MeteringWriteOutcome, 'success'>): void {
    try {
      writeFailures.inc({ reason });
    } catch {
      // Metrics must never affect a completed customer response.
    }
  }

  recordBilledUndelivered(operation: OperationId): void {
    try {
      billedUndelivered.inc({ operation });
    } catch {
      // Metrics must never affect a completed customer response.
    }
  }

  recordUndeliveredWriteFailed(operation: OperationId): void {
    try {
      billedUndeliveredWriteFailures.inc({ operation });
    } catch {
      // Metrics must never affect a completed customer response.
    }
  }
}
