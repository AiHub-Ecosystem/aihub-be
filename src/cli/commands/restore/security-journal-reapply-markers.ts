import { internalError } from '@/common/errors/app-error';
import {
  markSecurityJournalEntry,
  organizationTransaction,
} from '@/modules/persistence/persistence.module';
import type {
  SecurityJournalPayloadRecord,
  SecurityJournalReapplyClient,
} from './security-journal-reapply-types';

const ROLLBACK_HELD_PROBE = internalError(
  'security journal held-entry probe rollback',
);
const HELD_PROBE_BATCH_SIZE = 100;

export interface HeldProbeClient {
  $transaction<T>(
    operation: (transaction: {
      $executeRawUnsafe(sql: string, ...values: unknown[]): Promise<unknown>;
    }) => Promise<T>,
  ): Promise<T>;
}

export async function markRecord(
  client: SecurityJournalReapplyClient,
  record: SecurityJournalPayloadRecord,
): Promise<boolean> {
  if (record.entry.organizationId !== undefined)
    return await organizationTransaction(
      client,
      record.entry.organizationId,
      async (transaction) =>
        await markSecurityJournalEntry(transaction, record),
    );
  return await client.$transaction(
    async (transaction) => await markSecurityJournalEntry(transaction, record),
  );
}

export async function findHeldSecurityJournalEntries(
  client: HeldProbeClient,
  records: readonly SecurityJournalPayloadRecord[],
): Promise<ReadonlySet<string>> {
  const held = new Set<string>();
  for (
    let offset = 0;
    offset < records.length;
    offset += HELD_PROBE_BATCH_SIZE
  ) {
    const batch = records.slice(offset, offset + HELD_PROBE_BATCH_SIZE);
    try {
      await client.$transaction(async (transaction) => {
        for (const record of batch) {
          if (!(await markSecurityJournalEntry(transaction, record)))
            held.add(record.id);
        }
        throw ROLLBACK_HELD_PROBE;
      });
    } catch (error) {
      if (error !== ROLLBACK_HELD_PROBE) throw error;
    }
  }
  return held;
}
