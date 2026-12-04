import type { UndeliverableRecipientRepository } from '@/modules/auth/public/undeliverable-recipient';
import {
  runUndeliverableRecipientListCommand,
  runUndeliverableRecipientRemoveCommand,
} from './undeliverable-recipient';

function repository(): UndeliverableRecipientRepository & {
  readonly calls: Array<Record<string, unknown>>;
} {
  const calls: Array<Record<string, unknown>> = [];
  return {
    calls,
    close: async () => undefined,
    decrypt: (ciphertext) => ciphertext,
    list: async (input) => {
      calls.push({ operation: 'list', ...input });
      return {
        rows: [
          {
            id: 'urc_01J00000000000000000000000',
            address_ciphertext: 'person@example.com',
            reason: 'hard_bounce',
            first_event_at: new Date('2026-12-01T00:00:00Z'),
            last_event_at: new Date('2026-12-02T00:00:00Z'),
            event_count: '2',
            created_at: new Date('2026-12-01T00:00:00Z'),
            removed_at: null,
            removed_reason: null,
            removed_request_id: null,
            removed_actor_source: null,
          },
        ],
        nextCursor: 'next',
      };
    },
    remove: async (input) => {
      calls.push({ operation: 'remove', ...input });
      return input.dryRun ? 'would_remove' : 'removed';
    },
  };
}

describe('Undeliverable Recipient CLI commands', () => {
  it('lists bounded fields and cursor without changing the repository', async () => {
    const subject = repository();
    const output: string[] = [];
    await runUndeliverableRecipientListCommand({
      databaseUrl: 'postgres://unused',
      status: 'active',
      limit: 100,
      cursor: 'cursor',
      repository: subject,
      emit: (line) => output.push(line),
    });
    expect(output[0]).toContain('address=person@example.com');
    expect(output.at(-1)).toBe('next_cursor=next');
    expect(subject.calls).toEqual([
      { operation: 'list', status: 'active', limit: 100, cursor: 'cursor' },
    ]);
  });

  it('records dry-run and real removal with generated audit context', async () => {
    const subject = repository();
    const dryOutput: string[] = [];
    await runUndeliverableRecipientRemoveCommand({
      databaseUrl: 'postgres://unused',
      id: 'urc_01J00000000000000000000000',
      reason: 'mailbox restored',
      dryRun: true,
      repository: subject,
      emit: (line) => dryOutput.push(line),
      now: () => new Date('2026-12-04T00:00:00Z'),
    });
    expect(dryOutput[0]).toContain('Dry run: would remove');
    expect(subject.calls[0]?.['requestId']).toMatch(/^req_/);
    expect(subject.calls[0]?.['removedReason']).toBeUndefined();

    await runUndeliverableRecipientRemoveCommand({
      databaseUrl: 'postgres://unused',
      id: 'urc_01J00000000000000000000000',
      reason: 'mailbox restored',
      dryRun: false,
      repository: subject,
      emit: () => undefined,
      now: () => new Date('2026-12-04T00:00:00Z'),
    });
    expect(subject.calls[1]?.['requestId']).toMatch(/^req_/);
    expect(subject.calls[1]?.['actorSource']).toBeUndefined();
  });
});
