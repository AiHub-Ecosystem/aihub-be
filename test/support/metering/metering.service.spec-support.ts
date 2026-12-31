import type {
  PostgresRawParameter,
  PostgresRawRow,
  PrismaClient,
} from '@/modules/persistence/persistence.module';
import { prismaFromLegacyUnsafe } from '@/modules/persistence/testing/query-fake-client';

import type { OperationId } from '@/catalog/operations/operation-id';
import type {
  QuotaCounterPort,
  QuotaCounterSpendRequest,
  QuotaIncrementResult,
} from '@/modules/metering/quota/application/quota-counter.port';
import type { MeteringFinalizeInput } from '@/modules/metering/usage-recording/application/ports/metering-finalizer.port';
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
import type { PrismaMeteringClient } from '@/modules/metering/usage-recording/infrastructure/prisma-metering.client';

type MeteringModelArguments = Readonly<Record<string, PostgresRawParameter>>;
type MeteringLegacyModel = {
  readonly create: (args: MeteringModelArguments) => Promise<PostgresRawRow>;
  readonly createMany: (
    args: MeteringModelArguments,
  ) => Promise<{ count: number }>;
};
type MeteringLegacyTransaction = {
  readonly $queryRawUnsafe: (
    text: string,
    ...values: PostgresRawParameter[]
  ) => Promise<readonly PostgresRawRow[]>;
} & Partial<Record<'usageRecord' | 'undeliveredResponse', MeteringLegacyModel>>;

/**
 * A Prisma client fake for the metering repositories: transactions run the
 * callback against a stub transaction whose `set_config` probe is a no-op,
 * and the named delegate records its `create` calls.
 */
export function createFakePrismaMeteringClient(
  delegate: 'usageRecord' | 'undeliveredResponse',
  options: { createFails?: Error } = {},
) {
  const create = jest.fn(
    async (_args: MeteringModelArguments): Promise<PostgresRawRow> => {
      if (options.createFails !== undefined) {
        throw options.createFails;
      }
      return {};
    },
  );
  const createMany = jest.fn(async (_args: MeteringModelArguments) => {
    if (options.createFails !== undefined) {
      throw options.createFails;
    }
    return { count: 1 };
  });
  const client = prismaFromLegacyUnsafe({
    transaction: async <T>(
      callback: (tx: MeteringLegacyTransaction) => Promise<T>,
    ) =>
      callback({
        $queryRawUnsafe: async (
          text: string,
        ): Promise<readonly PostgresRawRow[]> => {
          if (text.includes('set_config')) return [];
          return [];
        },
        [delegate]: { create, createMany },
      }),
    [delegate]: { create, createMany },
  }) as PrismaClient;
  return { client: client as PrismaMeteringClient, create, createMany };
}

export class FakeUsageRepository implements UsageRepositoryPort {
  readonly records: UsageRecord[] = [];
  shouldFail = false;
  delayMs = 0;
  attempts = 0;
  onInsert:
    | ((record: UsageRecord, attempt: number) => Promise<void>)
    | undefined;

  async insert(record: UsageRecord): Promise<void> {
    this.attempts += 1;
    if (this.onInsert !== undefined) {
      await this.onInsert(record, this.attempts);
      return;
    }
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
  throwOnWriteFailed = false;

  writeFailed(record: UsageRecord, reason?: 'timeout' | 'error'): void {
    this.records.push(record);
    this.reasons.push(reason);
    if (this.throwOnWriteFailed) {
      throw new Error('failure logger threw');
    }
  }
}

export class FakeQuotaCounter implements QuotaCounterPort {
  readonly increments: string[] = [];
  readonly requestIds: string[] = [];
  readonly releases: string[] = [];
  readonly occurredAt: Date[] = [];
  private readonly seen = new Set<string>();
  shouldFail = false;
  releaseShouldFail = false;
  releaseThrowsSync = false;

  read(): Promise<number> {
    return Promise.resolve(0);
  }

  async increment(
    input: QuotaCounterSpendRequest,
  ): Promise<QuotaIncrementResult> {
    if (this.shouldFail) {
      throw new Error('quota counter unavailable');
    }
    if (this.seen.has(input.requestId)) return 'already';
    this.seen.add(input.requestId);
    this.increments.push(input.organizationId);
    this.requestIds.push(input.requestId);
    if (input.occurredAt !== undefined) this.occurredAt.push(input.occurredAt);
    return 'counted';
  }

  release(input: QuotaCounterSpendRequest): Promise<void> {
    this.releases.push(input.requestId);
    if (this.releaseThrowsSync) {
      throw new Error('quota release threw synchronously');
    }
    if (this.releaseShouldFail) {
      return Promise.reject(new Error('quota release unavailable'));
    }
    return Promise.resolve();
  }
}

/**
 * For tests that do not assert quota behavior. Test support only: a composition
 * root must bind a real QuotaCounterPort instead.
 */
export const INERT_QUOTA_COUNTER: Pick<
  QuotaCounterPort,
  'increment' | 'release'
> = {
  increment: async () => 'counted',
  release: async () => undefined,
};

export class FakeTelemetry implements MeteringTelemetryPort {
  recordWorkerDispatch(): void {}
  readonly durations: Array<{
    outcome: MeteringWriteOutcome;
    seconds: number;
  }> = [];
  readonly failures: Array<Exclude<MeteringWriteOutcome, 'success'>> = [];
  readonly billedUndelivered: OperationId[] = [];
  readonly undeliveredWriteFailures: OperationId[] = [];
  throwOnWriteFailed = false;

  writeDurationSeconds(outcome: MeteringWriteOutcome, seconds: number): void {
    this.durations.push({ outcome, seconds });
  }

  writeFailed(reason: Exclude<MeteringWriteOutcome, 'success'>): void {
    this.failures.push(reason);
    if (this.throwOnWriteFailed) {
      throw new Error('telemetry writeFailed threw');
    }
  }

  recordBilledUndelivered(operation: OperationId): void {
    this.billedUndelivered.push(operation);
  }

  recordUndeliveredWriteFailed(operation: OperationId): void {
    this.undeliveredWriteFailures.push(operation);
  }
}

export class FakeUndeliveredResponseRepository
  implements UndeliveredResponseRepositoryPort
{
  readonly records: UndeliveredResponseRecord[] = [];
  shouldFail = false;

  async insert(record: UndeliveredResponseRecord): Promise<void> {
    if (this.shouldFail) {
      throw new Error('database unavailable');
    }
    this.records.push({ ...record });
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
