import type { PrismaMeteringClient } from '@/modules/metering/usage-recording/infrastructure/prisma-metering.client';

import type { ErasureSubject } from '@/modules/idempotency/application/subject-erasure.port';

// The runtime role holds no UPDATE on usage_records (ops/postgres/provision-roles.sql).
// This SECURITY DEFINER function is the single append-only exception (ADR-0231 D7).
const ANONYMIZE_ACTOR_BATCH_SQL = `
  SELECT public.anonymize_usage_actor($1, $2, $3) AS anonymized
`;

export class PostgresUsageActorAnonymizationRepository {
  constructor(private readonly client: PrismaMeteringClient) {}

  async anonymizeActorBatch(
    subject: ErasureSubject,
    limit: number,
  ): Promise<number> {
    // The function is the owner-role boundary, like the retention prune (#393).
    const rows = await this.client.$queryRawUnsafe<
      readonly { anonymized: number }[]
    >(
      ANONYMIZE_ACTOR_BATCH_SQL,
      subject.organizationId,
      subject.endUserId,
      limit,
    );
    return Number(rows[0]?.anonymized ?? 0);
  }
}
