import { completedReplayOperations } from '@/catalog/operations/operation-catalog';
import type { OperationId } from '@/catalog/operations/operation-id';
import type { IdempotencyServicePort } from '@/modules/idempotency/application/idempotency-service.port';
import type {
  CompletedIdempotencyReplay,
  IdempotencyEnvironment,
} from '@/modules/idempotency/public/idempotency-operation';

/**
 * The operations whose confirmed completed replay bypasses exhausted quota,
 * read from the catalog's `completedReplaySkipsQuota` membership flag. Replay
 * is a read of a stored result, so it never dispatches or charges again.
 */
const WRITING_REPLAY_OPERATIONS: ReadonlySet<OperationId> = new Set(
  completedReplayOperations(),
);

export function isCompletedWritingReplayEligible(
  operation: OperationId,
  idempotencyKey: string | undefined,
): idempotencyKey is string {
  return (
    idempotencyKey !== undefined && WRITING_REPLAY_OPERATIONS.has(operation)
  );
}

export interface CompletedWritingReplayAttempt {
  readonly organizationId: string;
  readonly operation: OperationId;
  readonly environment: IdempotencyEnvironment;
  readonly idempotencyKey: string | undefined;
  readonly actorId: string;
  readonly requestBody: unknown;
}

/** A confirmed completed replay bypasses exhausted quota without another dispatch or charge. */
export async function findCompletedWritingReplay(
  idempotency: IdempotencyServicePort | undefined,
  attempt: CompletedWritingReplayAttempt,
): Promise<CompletedIdempotencyReplay | undefined> {
  const {
    organizationId,
    operation,
    environment,
    idempotencyKey,
    actorId,
    requestBody,
  } = attempt;
  if (
    idempotency?.findCompletedReplay === undefined ||
    !isCompletedWritingReplayEligible(operation, idempotencyKey)
  ) {
    return undefined;
  }

  return idempotency.findCompletedReplay({
    organizationId,
    operation,
    environment,
    actorId,
    idempotencyKey,
    requestBody,
  });
}
