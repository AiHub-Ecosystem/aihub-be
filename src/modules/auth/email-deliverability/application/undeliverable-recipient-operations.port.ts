import type { UndeliverableRecipientRekeyRepository } from './undeliverable-recipient-rekey';

export type ListingStatus = 'active' | 'removed' | 'all';

export interface ListingRow {
  readonly id: string;
  readonly address_ciphertext: string;
  readonly reason: string;
  readonly first_event_at: Date;
  readonly last_event_at: Date;
  readonly event_count: string | number | bigint;
  readonly created_at: Date;
  readonly removed_at: Date | null;
  readonly removed_reason: string | null;
  readonly removed_request_id: string | null;
  readonly removed_actor_source: string | null;
}

export interface Cursor {
  readonly createdAt: string;
  readonly id: string;
}

export interface UndeliverableRecipientRepository
  extends UndeliverableRecipientRekeyRepository {
  close(): Promise<void>;
  decrypt(ciphertext: string): string;
  fingerprintFor(keyVersion: string, address: string): string;
  seal(address: string): string;
  currentKeyId(): string;
  list(input: {
    readonly status: ListingStatus;
    readonly limit: number;
    readonly cursor?: string;
  }): Promise<{
    readonly rows: readonly ListingRow[];
    readonly nextCursor?: string;
  }>;
  remove(input: {
    readonly id: string;
    readonly reason: string;
    readonly requestId: string;
    readonly occurredAt: Date;
    readonly dryRun: boolean;
  }): Promise<
    | 'removed'
    | 'already_removed'
    | 'not_found'
    | 'would_remove'
    | 'would_already_removed'
  >;
}
