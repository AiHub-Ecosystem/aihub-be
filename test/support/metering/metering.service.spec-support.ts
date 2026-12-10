import type { QuotaCounterPort } from '@/modules/metering/quota/application/quota-counter.port';
import type { MeteringFinalizeInput } from '@/modules/metering/usage-recording/application/ports/metering-finalizer.port';
import type { MeteringFailureLoggerPort } from '@/modules/metering/usage-recording/application/ports/metering-logger.port';
import type {
  MeteringTelemetryPort,
  MeteringWriteOutcome,
} from '@/modules/metering/usage-recording/application/ports/metering-telemetry.port';
import type {
  UsageRecord,
  UsageRepositoryPort,
} from '@/modules/metering/usage-recording/application/ports/usage-repository.port';

export class FakeUsageRepository implements UsageRepositoryPort {
  readonly records: UsageRecord[] = [];
  shouldFail = false;
  delayMs = 0;

  async insert(record: UsageRecord): Promise<void> {
    if (this.delayMs > 0) {
      // real-timer-ok: the test measures a real metering deadline against a late write
      await new Promise((resolve) => setTimeout(resolve, this.delayMs));
    }
    if (this.shouldFail) {
      throw new Error('database unavailable');
    }
    this.records.push(record);
  }
}

export class FakeFailureLogger implements MeteringFailureLoggerPort {
  readonly records: UsageRecord[] = [];
  readonly reasons: Array<'timeout' | 'error' | undefined> = [];

  writeFailed(record: UsageRecord, reason?: 'timeout' | 'error'): void {
    this.records.push(record);
    this.reasons.push(reason);
  }
}

export class FakeQuotaCounter implements QuotaCounterPort {
  readonly increments: string[] = [];
  readonly occurredAt: Date[] = [];
  shouldFail = false;

  read(): Promise<number> {
    return Promise.resolve(0);
  }

  async increment(input: {
    readonly organizationId: string;
    readonly occurredAt?: Date;
  }): Promise<void> {
    if (this.shouldFail) {
      throw new Error('quota counter unavailable');
    }
    this.increments.push(input.organizationId);
    if (input.occurredAt !== undefined) this.occurredAt.push(input.occurredAt);
  }
}

export class FakeTelemetry implements MeteringTelemetryPort {
  recordWorkerDispatch(): void {}
  readonly durations: Array<{
    outcome: MeteringWriteOutcome;
    seconds: number;
  }> = [];
  readonly failures: Array<Exclude<MeteringWriteOutcome, 'success'>> = [];

  writeDurationSeconds(outcome: MeteringWriteOutcome, seconds: number): void {
    this.durations.push({ outcome, seconds });
  }

  writeFailed(reason: Exclude<MeteringWriteOutcome, 'success'>): void {
    this.failures.push(reason);
  }
}

export const input: MeteringFinalizeInput = {
  requestId: 'req_01J8QK3M7XW2P5NRTVA9BCDEFG',
  organizationId: 'org_acme',
  apiKeyId: 'ak_backend',
  actorId: 'student_123',
  operation: 'writing.task1.grade',
  environment: 'production',
  outcome: 'success',
  httpStatus: 200,
  usage: { inputTokens: 12, outputTokens: 8, totalTokens: 20 },
  models: [{ provider: 'provider-y', name: 'model-x' }],
  totalMs: 100,
  downstreamMs: 80,
  aiProcessingMs: 70,
};
