import type {
  UsageRecord,
  UsageRepositoryPort,
} from '@/modules/metering/usage-recording/application/ports/usage-repository.port';
import { Prisma } from '@prisma-client/client';

import type { PrismaMeteringClient } from '@/modules/metering/usage-recording/infrastructure/prisma-metering.client';
import { organizationTransaction } from '@/modules/persistence/persistence.module';
export type { PrismaMeteringClient } from '@/modules/metering/usage-recording/infrastructure/prisma-metering.client';

export class PostgresUsageRepository implements UsageRepositoryPort {
  constructor(private readonly client: PrismaMeteringClient) {}

  async insert(record: UsageRecord): Promise<void> {
    // Idempotent by request ID (ADR-0257): a repeated finalization, a commit
    // whose acknowledgement was lost, or the recovery sweep racing the normal
    // path leaves exactly one row. `skipDuplicates` is ON CONFLICT DO
    // NOTHING, so a conflict lands silently instead of throwing.
    await organizationTransaction(
      this.client,
      record.organizationId,
      async (transaction) => {
        await transaction.usageRecord.createMany({
          data: [
            {
              requestId: record.requestId,
              organizationId: record.organizationId,
              apiKeyId: record.apiKeyId,
              actorId: record.actorId ?? null,
              service: record.service,
              operation: record.operation,
              environment: record.environment,
              outcome: record.outcome,
              httpStatus: record.httpStatus,
              errorCode: record.errorCode ?? null,
              billableRequests: record.billableRequests,
              inputTokens: record.usage?.inputTokens ?? null,
              outputTokens: record.usage?.outputTokens ?? null,
              totalTokens: record.usage?.totalTokens ?? null,
              models:
                record.models === undefined
                  ? Prisma.DbNull
                  : record.models.map(({ provider, name }) => ({
                      provider,
                      name,
                    })),
              meteringStatus: record.meteringStatus,
              totalMs: record.totalMs,
              downstreamMs: record.downstreamMs ?? null,
              aiProcessingMs: record.aiProcessingMs ?? null,
              billingBasis: record.billingBasis,
              recoveredAt: record.recoveredAt ?? null,
              ...(record.occurredAt === undefined
                ? {}
                : { createdAt: record.occurredAt }),
            },
          ],
          skipDuplicates: true,
        });
      },
    );
  }

  async close(): Promise<void> {
    await this.client.close?.();
  }

  async onModuleDestroy(): Promise<void> {
    await this.close();
  }
}
