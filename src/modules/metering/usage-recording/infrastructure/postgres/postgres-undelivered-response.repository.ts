import type {
  UndeliveredResponseRecord,
  UndeliveredResponseRepositoryPort,
} from '@/modules/metering/usage-recording/application/ports/undelivered-response-repository.port';
import type { PrismaMeteringClient } from '@/modules/metering/usage-recording/infrastructure/prisma-metering.client';
import { organizationTransaction } from '@/modules/persistence/persistence.module';

export class PostgresUndeliveredResponseRepository
  implements UndeliveredResponseRepositoryPort
{
  constructor(private readonly client: PrismaMeteringClient) {}

  async insert(record: UndeliveredResponseRecord): Promise<void> {
    // One row per billed request: the primary key refuses a second write
    // rather than overwriting the first (ADR-0258).
    await organizationTransaction(
      this.client,
      record.organizationId,
      async (transaction) => {
        await transaction.undeliveredResponse.create({
          data: {
            requestId: record.requestId,
            organizationId: record.organizationId,
            operation: record.operation,
          },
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
