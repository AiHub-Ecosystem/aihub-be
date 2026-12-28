import {
  type MeteringMode,
  OPERATION_CATALOG,
  type OperationDef,
} from '@/catalog/operations/operation-catalog';
import { isUsableCount } from '@/common/counts/is-usable-count';
import type {
  QuotaCounterPort,
  QuotaCounterSpendRequest,
} from '@/modules/metering/quota/application/quota-counter.port';
import type { MeteringDownstreamId } from '@/modules/metering/usage-recording/application/metering-downstream';
import type {
  MeteringFinalizeInput,
  MeteringFinalizerPort,
  MeteringStatus,
  MeteringWriteResult,
} from '@/modules/metering/usage-recording/application/ports/metering-finalizer.port';
import type { MeteringFailureLoggerPort } from '@/modules/metering/usage-recording/application/ports/metering-logger.port';
import type {
  MeteringTelemetryPort,
  MeteringWriteOutcome,
} from '@/modules/metering/usage-recording/application/ports/metering-telemetry.port';
import type {
  UndeliveredResponseRecord,
  UndeliveredResponseRepositoryPort,
} from '@/modules/metering/usage-recording/application/ports/undelivered-response-repository.port';
import type {
  UsageRecord,
  UsageRepositoryPort,
} from '@/modules/metering/usage-recording/application/ports/usage-repository.port';
import { normalizeMeteringTelemetry } from './metering.telemetry';

export const DOWNSTREAM_USAGE_REPORTING = {
  'ai-writing': false,
  'ai-speaking': true,
} as const satisfies Record<MeteringDownstreamId, boolean>;

/**
 * Bound on how long a Metering write may hold the request path (#229).
 * Healthy inserts land in 2-3ms (p99 <15ms); 100ms is ~7x that p99 and
 * 10x under the pool's 1s connect timeout, so a slow DB cannot push a full
 * second of latency onto a request that already finished its real work.
 */
export const METERING_WRITE_TIMEOUT_MS = 100;

const NOOP_LOGGER: MeteringFailureLoggerPort = {
  writeFailed: () => undefined,
};
const NOOP_TELEMETRY: MeteringTelemetryPort = {
  recordWorkerDispatch: () => undefined,
  writeDurationSeconds: () => undefined,
  writeFailed: () => undefined,
  recordBilledUndelivered: () => undefined,
  recordUndeliveredWriteFailed: () => undefined,
};
const NOOP_UNDELIVERED_REPOSITORY: UndeliveredResponseRepositoryPort = {
  insert: async () => undefined,
};

function nonNegativeInteger(value: number | undefined): number | undefined {
  return isUsableCount(value) ? value : undefined;
}

function safeText(value: string | undefined): string | undefined {
  if (value === undefined) {
    return undefined;
  }

  const trimmed = value.trim();
  return trimmed.length > 0 && trimmed.length <= 128 ? trimmed : undefined;
}

export function resolveMeteringStatus(input: {
  readonly mode: MeteringMode;
  readonly usageReportingExpected: boolean;
  readonly usage?: {
    readonly inputTokens?: number;
    readonly outputTokens?: number;
    readonly totalTokens?: number;
  };
  readonly modelCalled?: boolean;
  readonly quotaUnverified?: boolean;
}): MeteringStatus {
  if (input.quotaUnverified === true) {
    return 'quota_unverified';
  }
  if (input.mode === 'none') {
    return 'not_applicable';
  }
  if (input.modelCalled !== true) {
    return 'not_applicable';
  }

  const usage = input.usage;
  const complete =
    usage?.inputTokens !== undefined &&
    usage.outputTokens !== undefined &&
    usage.totalTokens !== undefined &&
    [usage.inputTokens, usage.outputTokens, usage.totalTokens].every((value) =>
      isUsableCount(value),
    );
  if (complete) {
    return 'complete';
  }
  return input.usageReportingExpected ? 'missing_usage' : 'not_applicable';
}

/**
 * The one builder of a Metering record from finalizer input. Exported for
 * the recovery sweep (ADR-0257), the second writer of the original record:
 * it rebuilds the row from stored evidence through this same builder, then
 * stamps `recoveredAt` and its billable flag on the result.
 */
export function buildUsageRecord(
  input: MeteringFinalizeInput,
  catalog: Readonly<
    Record<string, Pick<OperationDef, 'meteringMode' | 'downstream'>>
  > = OPERATION_CATALOG,
): UsageRecord {
  const telemetry = normalizeMeteringTelemetry(input);
  const operation =
    catalog[input.operation] ?? OPERATION_CATALOG[input.operation];
  const mode = operation.meteringMode;
  const meteringStatus =
    input.quotaUnverified === true
      ? 'quota_unverified'
      : resolveMeteringStatus({
          mode,
          usageReportingExpected:
            DOWNSTREAM_USAGE_REPORTING[operation.downstream],
          ...(telemetry.usage === undefined ? {} : { usage: telemetry.usage }),
          ...(input.quotaUnverified === undefined
            ? {}
            : { quotaUnverified: input.quotaUnverified }),
          ...(input.modelCalled === undefined
            ? { modelCalled: input.outcome === 'success' }
            : { modelCalled: input.modelCalled }),
        });
  const billableRequests =
    mode === 'model' &&
    input.outcome === 'success' &&
    input.idempotentReplay !== true
      ? 1
      : 0;
  const actorId = safeText(input.actorId);
  const errorCode = safeText(input.errorCode);
  const downstreamMs = nonNegativeInteger(input.downstreamMs);

  return {
    requestId: input.requestId,
    organizationId: input.organizationId,
    apiKeyId: input.apiKeyId,
    ...(actorId === undefined ? {} : { actorId }),
    service: input.operation.split('.')[0] ?? 'unknown',
    operation: input.operation,
    environment: input.environment,
    outcome: input.outcome,
    httpStatus: input.httpStatus,
    ...(errorCode === undefined ? {} : { errorCode }),
    billableRequests,
    ...(telemetry.usage === undefined ? {} : { usage: telemetry.usage }),
    ...(telemetry.models === undefined ? {} : { models: telemetry.models }),
    meteringStatus,
    totalMs: nonNegativeInteger(input.totalMs) ?? 0,
    ...(downstreamMs === undefined ? {} : { downstreamMs }),
    ...(telemetry.aiProcessingMs === undefined
      ? {}
      : { aiProcessingMs: telemetry.aiProcessingMs }),
    billingBasis: input.billingBasis ?? 'response',
    ...(input.occurredAt === undefined ? {} : { occurredAt: input.occurredAt }),
  };
}

export class MeteringService implements MeteringFinalizerPort {
  constructor(
    private readonly repository: UsageRepositoryPort,
    private readonly logger: MeteringFailureLoggerPort = NOOP_LOGGER,
    private readonly quotaCounter: Pick<
      QuotaCounterPort,
      'increment' | 'release'
    >,
    private readonly catalog: Readonly<
      Record<string, Pick<OperationDef, 'meteringMode' | 'downstream'>>
    > = OPERATION_CATALOG,
    private readonly telemetry: MeteringTelemetryPort = NOOP_TELEMETRY,
    private readonly undeliveredRepository: UndeliveredResponseRepositoryPort = NOOP_UNDELIVERED_REPOSITORY,
  ) {}

  async finalize(input: MeteringFinalizeInput): Promise<MeteringWriteResult> {
    let record = buildUsageRecord(input, this.catalog);
    const spend = {
      organizationId: input.organizationId,
      requestId: input.requestId,
      ...(input.occurredAt === undefined
        ? {}
        : { occurredAt: input.occurredAt }),
    };
    let counted = false;
    if (input.quotaTracked === true && record.billableRequests === 1) {
      try {
        counted = (await this.quotaCounter.increment(spend)) === 'counted';
      } catch {
        record = { ...record, meteringStatus: 'quota_unverified' };
      }
    }
    input.onRecordResolved?.(record.meteringStatus);
    const outcome = await this.writeBounded(
      record,
      counted ? spend : undefined,
    );
    // Announced only for a row the insert confirmed (#646), and so also after
    // the quota mutation that can still change the status.
    if (outcome === 'landed') {
      input.onStatusWritten?.(record.meteringStatus);
    }
    if (outcome === 'failed' && counted) {
      await this.releaseQuota(spend);
    }
    // Stamped only once the write outcome is known: an abort landing during
    // the write must not record an Undelivered response beside a record that
    // definitively failed to land (ADR-0258). A timed-out write may still
    // land, so timeout counts as billed here, as below.
    input.onBillableWritten?.(
      record.billableRequests === 1 && outcome !== 'failed',
    );
    // The client already left (ADR-0258): a billed record whose connection
    // closed before the reply was sent leaves its Undelivered response row
    // beside the usage record, still inside the finalize that precedes the
    // send. Background completions are excluded: their caller already
    // received the 504 this record completes, so no reply was in flight.
    if (
      outcome !== 'failed' &&
      record.billableRequests === 1 &&
      record.billingBasis === 'response' &&
      input.connectionAbortedBeforeResponse === true
    ) {
      await this.recordUndeliveredBounded({
        requestId: record.requestId,
        organizationId: record.organizationId,
        operation: input.operation,
      });
    }
    return outcome;
  }

  async recordUndeliveredResponse(
    record: UndeliveredResponseRecord,
  ): Promise<void> {
    await this.recordUndeliveredBounded(record);
  }

  // No time bound here, unlike the usage write: this insert is only
  // attempted once the client has already gone, database statement timeouts
  // backstop it, and racing it against a timer could count a failure for a
  // row that then lands — the metric and the statement must agree (ADR-0258).
  private async recordUndeliveredBounded(
    record: UndeliveredResponseRecord,
  ): Promise<void> {
    let landed = true;
    try {
      await this.undeliveredRepository.insert(record);
    } catch {
      landed = false;
    }
    try {
      if (landed) {
        this.telemetry.recordBilledUndelivered(record.operation);
      } else {
        // Treated as delivered (ADR-0258): no row, and the billed-undelivered
        // counter does not move — only the failure counter does.
        this.telemetry.recordUndeliveredWriteFailed(record.operation);
      }
    } catch {
      // Metrics must never affect a completed customer response.
    }
  }

  private async writeBounded(
    record: UsageRecord,
    releaseSpend: QuotaCounterSpendRequest | undefined,
  ): Promise<MeteringWriteResult> {
    const startedAt = performance.now();
    const { outcome, inFlight } = await this.runBounded(async () =>
      this.repository.insert(record),
    );
    this.telemetry.writeDurationSeconds(
      outcome === 'landed'
        ? 'success'
        : outcome === 'failed'
          ? 'error'
          : 'timeout',
      (performance.now() - startedAt) / 1000,
    );
    if (outcome === 'landed') {
      return outcome;
    }
    if (outcome === 'timeout') {
      void this.followTimedOutWrite(record, inFlight, releaseSpend);
      return outcome;
    }
    this.telemetry.writeFailed('error');
    this.logLost(record, 'error');
    return outcome;
  }

  private async runBounded(run: () => Promise<void>): Promise<{
    readonly outcome: MeteringWriteResult;
    readonly inFlight: Promise<{ readonly kind: 'landed' | 'failed' }>;
  }> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = Symbol('timedOut');
    const timeout = new Promise<typeof timedOut>((resolve) => {
      timer = setTimeout(() => resolve(timedOut), METERING_WRITE_TIMEOUT_MS);
    });
    // The insert that outlives the race still lands when it lands. A retry of
    // it cannot duplicate the record: the insert keeps one row per request ID.
    const landed = Promise.resolve()
      .then(run)
      .then(() => ({ kind: 'landed' as const }))
      .catch((_error: unknown) => ({ kind: 'failed' as const }));
    try {
      const outcome = await Promise.race([landed, timeout]);
      return {
        outcome: outcome === timedOut ? 'timeout' : outcome.kind,
        inFlight: landed,
      };
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
    }
  }

  private async followTimedOutWrite(
    record: UsageRecord,
    inFlight: Promise<{ readonly kind: 'landed' | 'failed' }>,
    releaseSpend: QuotaCounterSpendRequest | undefined,
  ): Promise<void> {
    const first = await inFlight;
    if (first.kind === 'landed') {
      return;
    }
    try {
      await this.repository.insert(record);
      return;
    } catch {
      // The repeat also failed; report the timeout loss once and release below.
    }
    try {
      this.telemetry.writeFailed('timeout');
    } catch {
      // Metrics must never disrupt background settlement.
    }
    this.logLost(record, 'timeout');
    if (releaseSpend !== undefined) {
      await this.releaseQuota(releaseSpend);
    }
  }

  private async releaseQuota(spend: QuotaCounterSpendRequest): Promise<void> {
    try {
      await this.quotaCounter.release(spend);
    } catch {
      // Compensation failure is visible as quota drift; the scrubber heals it.
    }
  }

  private logLost(
    record: UsageRecord,
    reason: Exclude<MeteringWriteOutcome, 'success'>,
  ): void {
    try {
      this.logger.writeFailed(record, reason);
    } catch {
      // A telemetry breadcrumb must never change the customer response.
    }
  }
}
