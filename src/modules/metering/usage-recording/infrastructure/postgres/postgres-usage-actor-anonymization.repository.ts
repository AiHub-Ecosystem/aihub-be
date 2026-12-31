import type { PrismaMeteringClient } from '@/modules/metering/usage-recording/infrastructure/prisma-metering.client';

import type { ErasureSubject } from '@/modules/privacy/public/erasure-subject';

// The runtime role holds no UPDATE on usage_records (ops/postgres/provision-roles.sql).
// This SECURITY DEFINER function is the single append-only exception (ADR-0231 D7).
import { queryRawRows } from '@/modules/persistence/persistence.module';
const ANONYMIZE_ACTOR_BATCH_SQL = `
  SELECT public.anonymize_usage_actor($1, $2, $3) AS anonymized
`;

const REMAINING_ACTOR_ROWS_SQL = `
  SELECT count(*)::int AS remaining
  FROM usage_records
  WHERE organization_id = $1 AND actor_id = $2
`;

export interface UsageActorErasureBatch {
  readonly erased: number;
  readonly pending: number;
}

export class PostgresUsageActorAnonymizationRepository {
  constructor(private readonly client: PrismaMeteringClient) {}

  async anonymizeActorBatch(
    subject: ErasureSubject,
    limit: number,
  ): Promise<number> {
    // The function is the owner-role boundary, like the retention prune (#393).
    const rows = await queryRawRows<{ anonymized: number }>(
      this.client,
      ANONYMIZE_ACTOR_BATCH_SQL,
      [subject.organizationId, subject.endUserId, limit],
      { anonymized: 'pg/int4@1' },
    );
    return Number(rows[0]?.anonymized ?? 0);
  }

  /**
   * One erasure pass. The function skips rows a concurrent transaction holds
   * (SKIP LOCKED), so the count taken after it, not the pass size, decides
   * whether any row still carries the actor (#2496).
   */
  async eraseActorBatch(
    subject: ErasureSubject,
    limit: number,
  ): Promise<UsageActorErasureBatch> {
    const erased = await this.anonymizeActorBatch(subject, limit);
    const rows = await queryRawRows<{ remaining: number }>(
      this.client,
      REMAINING_ACTOR_ROWS_SQL,
      [subject.organizationId, subject.endUserId],
      { remaining: 'pg/int4@1' },
    );
    return { erased, pending: Number(rows[0]?.remaining ?? 0) };
  }
}
