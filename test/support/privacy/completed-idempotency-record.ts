import type { PostgresIdempotencyRepository } from '@/modules/idempotency/infrastructure/postgres-idempotency.repository';

import { SHARED_OPERATION } from '../../db/tenant-isolation/fixtures';

/** Reserves and completes one subject-owned idempotency record to erase. */
export async function completedIdempotencyRecord(
  idempotency: PostgresIdempotencyRepository,
  requestId: string,
  subject: { readonly organizationId: string; readonly endUserId: string },
): Promise<void> {
  const input = {
    organizationId: subject.organizationId,
    operation: SHARED_OPERATION,
    actorScope: subject.endUserId,
    endUserId: subject.endUserId,
    idempotencyKey: `key_${requestId}`,
    fingerprintHex: 'a'.repeat(64),
    requestId,
    expiresAt: new Date(Date.now() + 86_400_000),
  };
  await idempotency.reserve(input);
  await idempotency.complete({
    ...input,
    responseStatus: 200,
    responseBody: { marker: requestId },
    meteringEvidence: { actorId: subject.endUserId },
  });
}
