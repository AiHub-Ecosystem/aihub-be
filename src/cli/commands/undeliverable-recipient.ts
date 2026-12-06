import { createOperatorAuthClient } from '@/cli/clients/operator-auth-client';
import { createCliRuntimeSecretProvider } from '@/cli/clients/runtime-secret-provider';
import { runOperatorCommand } from '@/cli/shared/operator-command-context';
import { internalError } from '@/common/errors/app-error';
import {
  type ListingStatus,
  UNDELIVERABLE_REKEY_BATCH_SIZE,
  type UndeliverableRecipientRepository,
  createOperatorUndeliverableRecipientRepository,
  rekeyUndeliverableRecipients,
} from '@/modules/auth/public/undeliverable-recipient';

export interface UndeliverableRecipientListCliInput {
  readonly databaseUrl: string;
  readonly status: ListingStatus;
  readonly limit: number;
  readonly cursor?: string;
  readonly repository?: UndeliverableRecipientRepository;
  readonly emit?: (line: string) => void;
}

export interface UndeliverableRecipientRemoveCliInput {
  readonly databaseUrl: string;
  readonly id: string;
  readonly reason: string;
  readonly dryRun: boolean;
  readonly repository?: UndeliverableRecipientRepository;
  readonly emit?: (line: string) => void;
  readonly now?: () => Date;
}

export interface UndeliverableRecipientRekeyCliInput {
  readonly databaseUrl: string;
  readonly toKey: string;
  readonly batchSize?: number;
  readonly dryRun: boolean;
  readonly repository?: UndeliverableRecipientRepository;
  readonly emit?: (line: string) => void;
}

export async function runUndeliverableRecipientListCommand(
  input: UndeliverableRecipientListCliInput,
): Promise<void> {
  const emit = input.emit ?? console.log;
  const repository =
    input.repository ??
    createOperatorUndeliverableRecipientRepository(
      await createOperatorAuthClient(input.databaseUrl),
      createCliRuntimeSecretProvider().getSnapshot().emailOutbox,
    );
  const { result } = await runOperatorCommand(repository, undefined, () =>
    repository.list({
      status: input.status,
      limit: input.limit,
      ...(input.cursor === undefined ? {} : { cursor: input.cursor }),
    }),
  );
  if (result.rows.length === 0) {
    emit('No Undeliverable Recipients found.');
    return;
  }
  for (const row of result.rows) {
    let address: string;
    try {
      address = repository.decrypt(row.address_ciphertext);
    } catch (error) {
      // A closed row may name a retired key (#2307): print the bounded
      // placeholder instead of failing the listing. An active row that
      // cannot be decrypted still fails the whole listing.
      if (row.removed_at === null) throw error;
      address = '<unavailable>';
    }
    emit(
      `id=${row.id} address=${address} reason=${row.reason} first_event=${row.first_event_at.toISOString()} last_event=${row.last_event_at.toISOString()} event_count=${String(row.event_count)} created_at=${row.created_at.toISOString()} removed_at=${row.removed_at?.toISOString() ?? '-'} removed_reason=${row.removed_reason ?? '-'} removed_request_id=${row.removed_request_id ?? '-'} removed_actor_source=${row.removed_actor_source ?? '-'}`,
    );
  }
  if (result.nextCursor !== undefined) emit(`next_cursor=${result.nextCursor}`);
}

export async function runUndeliverableRecipientRemoveCommand(
  input: UndeliverableRecipientRemoveCliInput,
): Promise<void> {
  const emit = input.emit ?? console.log;
  const repository =
    input.repository ??
    createOperatorUndeliverableRecipientRepository(
      await createOperatorAuthClient(input.databaseUrl),
      createCliRuntimeSecretProvider().getSnapshot().emailOutbox,
    );
  const { result, context } = await runOperatorCommand(
    repository,
    input.now,
    ({ requestId, occurredAt }) =>
      repository.remove({
        id: input.id,
        reason: input.reason,
        requestId,
        occurredAt,
        dryRun: input.dryRun,
      }),
  );
  if (result === 'not_found') {
    emit(`Undeliverable Recipient ${input.id} was not found.`);
  } else if (
    result === 'already_removed' ||
    result === 'would_already_removed'
  ) {
    emit(`Undeliverable Recipient ${input.id} is already removed.`);
  } else if (result === 'would_remove') {
    emit(
      `Dry run: would remove Undeliverable Recipient ${input.id}; nothing was changed.`,
    );
  } else {
    emit(
      `Removed Undeliverable Recipient ${input.id}; recorded as ${context.requestId}.`,
    );
  }
}

/**
 * Moves every active listing not under `--to-key` onto it, in bounded
 * batches (#2307). The target must be the loaded current key. Closed rows
 * are never rewritten. Unreadable rows are skipped and counted; the run
 * exits non-zero when any remain unreadable or outside the target.
 * `--dry-run` prints references per key version, active and closed
 * separately, and changes nothing.
 */
export async function runUndeliverableRecipientRekeyCommand(
  input: UndeliverableRecipientRekeyCliInput,
): Promise<void> {
  const emit = input.emit ?? console.log;
  const repository =
    input.repository ??
    createOperatorUndeliverableRecipientRepository(
      await createOperatorAuthClient(input.databaseUrl),
      createCliRuntimeSecretProvider().getSnapshot().emailOutbox,
    );
  const dryRun = input.dryRun === true;
  const outcome = await runOperatorCommand(repository, undefined, async () => {
    if (dryRun) {
      for (const reference of await repository.keyReferences()) {
        emit(
          `key_version=${reference.keyVersion} active=${reference.active} closed=${reference.closed}`,
        );
      }
    }
    return rekeyUndeliverableRecipients({
      repository,
      currentKeyId: repository.currentKeyId(),
      toKey: input.toKey,
      decrypt: (ciphertext) => repository.decrypt(ciphertext),
      fingerprint: (address) => repository.fingerprintFor(input.toKey, address),
      seal: (address) => repository.seal(address),
      batchSize: input.batchSize ?? UNDELIVERABLE_REKEY_BATCH_SIZE,
      dryRun,
    });
  });
  const { result: outcomeResult } = outcome;
  if (outcomeResult.kind === 'refused') {
    throw internalError(
      'email:undeliverable:rekey refused: --to-key is not the loaded current key',
    );
  }
  const summary = outcomeResult.summary;
  const summaryFields = {
    target_key_id: summary.targetKeyId,
    scanned: summary.scanned,
    rekeyed: summary.rekeyed,
    changed: summary.changed,
    duplicate_active: summary.duplicateActive,
    duplicate_active_ids: summary.duplicateActiveIds,
    unreadable: summary.unreadable,
    dry_run: summary.dryRun,
  };
  if (outcomeResult.kind === 'interrupted') {
    emit(
      JSON.stringify({
        event: 'undeliverable_recipient_rekey',
        status: 'incomplete',
        ...summaryFields,
      }),
    );
    throw internalError(
      `email:undeliverable:rekey interrupted after ${summary.scanned} listing(s); rerun to resume`,
      { cause: outcomeResult.cause },
    );
  }
  const failed =
    summary.unreadable > 0 ||
    summary.duplicateActive > 0 ||
    (!summary.dryRun && outcomeResult.summary.remaining > 0);
  emit(
    JSON.stringify({
      event: 'undeliverable_recipient_rekey',
      status: failed ? 'failed' : summary.dryRun ? 'preview' : 'ok',
      ...summaryFields,
      remaining: outcomeResult.summary.remaining,
    }),
  );
  if (failed) {
    if (outcomeResult.summary.duplicateActive > 0) {
      throw internalError(
        `email:undeliverable:rekey found ${outcomeResult.summary.duplicateActive} listing(s) that duplicate an active listing under the target key (${outcomeResult.summary.duplicateActiveIds.join(',')}); remove the older-key listing(s) so the address stays blocked by the other, then rerun`,
      );
    }
    throw internalError(
      `email:undeliverable:rekey left ${outcomeResult.summary.remaining} listing(s) outside the target key; fix unreadable rows or confirm the current key and rerun`,
    );
  }
}
