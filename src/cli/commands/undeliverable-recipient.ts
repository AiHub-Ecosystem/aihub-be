import { createOperatorAuthClient } from '@/cli/clients/operator-auth-client';
import { createCliRuntimeSecretProvider } from '@/cli/clients/runtime-secret-provider';
import { runOperatorCommand } from '@/cli/shared/operator-command-context';
import {
  type ListingStatus,
  type UndeliverableRecipientRepository,
  createOperatorUndeliverableRecipientRepository,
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
    const address = repository.decrypt(row.address_ciphertext);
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
