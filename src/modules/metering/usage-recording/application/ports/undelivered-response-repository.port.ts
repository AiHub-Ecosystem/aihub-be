import type { OperationId } from '@/catalog/operations/operation-id';

/**
 * One billed request whose response was never fully sent (ADR-0258, #406).
 * Written once beside the usage record, never updated; the absence of a row
 * means the response was sent.
 */
export interface UndeliveredResponseRecord {
  readonly requestId: string;
  readonly organizationId: string;
  readonly operation: OperationId;
}

export interface UndeliveredResponseRepositoryPort {
  insert(record: UndeliveredResponseRecord): Promise<void>;
  close?(): Promise<void>;
}

export const UNDELIVERED_RESPONSE_REPOSITORY = Symbol(
  'UNDELIVERED_RESPONSE_REPOSITORY',
);
