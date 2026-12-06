import type { UndeliverableRecipientRepository } from '@/modules/auth/public/undeliverable-recipient';
import {
  runUndeliverableRecipientListCommand,
  runUndeliverableRecipientRekeyCommand,
  runUndeliverableRecipientRemoveCommand,
} from './undeliverable-recipient';

function repository(): UndeliverableRecipientRepository & {
  readonly calls: Array<Record<string, unknown>>;
} {
  const calls: Array<Record<string, unknown>> = [];
  const rows = [
    {
      id: 'urc_01J00000000000000000000000',
      keyVersion: 'v1',
      addressCiphertext: 'person@example.com',
      addressHmac: 'hmac-v1',
    },
  ];
  let outside: typeof rows = [...rows];
  return {
    calls,
    close: async () => undefined,
    decrypt: (ciphertext) => ciphertext,
    fingerprintFor: (_keyVersion, address) => `hmac-for-${address}`,
    seal: (address) => address,
    currentKeyId: () => 'v2',
    keyReferences: async () => [
      { keyVersion: 'v1', active: 1, closed: 1 },
      { keyVersion: 'v2', active: 0, closed: 0 },
    ],
    listActiveOutsideKey: async (input) => {
      calls.push({ operation: 'listActiveOutsideKey', ...input });
      return outside
        .filter((row) => row.id > input.afterId)
        .slice(0, input.limit);
    },
    countActiveOutsideKey: async () => outside.length,
    rekeyActive: async (input) => {
      calls.push({ operation: 'rekeyActive', ...input });
      outside = outside.filter((row) => row.id !== input.id);
      return 'rekeyed';
    },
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

  it('rekeys active listings to the current key and refuses a non-current target', async () => {
    const subject = repository();
    const output: string[] = [];
    await runUndeliverableRecipientRekeyCommand({
      databaseUrl: 'postgres://unused',
      toKey: 'v2',
      dryRun: false,
      repository: subject,
      emit: (line) => output.push(line),
    });
    expect(output).toContainEqual(
      expect.stringContaining('"event":"undeliverable_recipient_rekey"'),
    );
    expect(output.join('\n')).toContain('"status":"ok"');
    expect(output.join('\n')).toContain('"rekeyed":1');
    expect(output.join('\n')).not.toContain('person@example.com');
    expect(output.join('\n')).not.toContain('hmac-v1');

    await expect(
      runUndeliverableRecipientRekeyCommand({
        databaseUrl: 'postgres://unused',
        toKey: 'v1',
        dryRun: false,
        repository: repository(),
        emit: () => undefined,
      }),
    ).rejects.toThrow('is not the loaded current key');

    await expect(
      runUndeliverableRecipientRekeyCommand({
        databaseUrl: 'postgres://unused',
        toKey: 'v2',
        dryRun: false,
        repository: repository(),
        emit: () => undefined,
      }),
    ).resolves.toBeUndefined();
  });

  it.each([false, true])(
    'fails on unreadable rows even with none remaining (dryRun=%s), printing only safe counts',
    async (dryRun) => {
      const subject = repository();
      subject.countActiveOutsideKey = async () => 0;
      subject.decrypt = () => {
        throw new Error('person@example.com hmac-v1 private-key-material');
      };
      const output: string[] = [];
      await expect(
        runUndeliverableRecipientRekeyCommand({
          databaseUrl: 'postgres://unused',
          toKey: 'v2',
          dryRun,
          repository: subject,
          emit: (line) => output.push(line),
        }),
      ).rejects.toThrow(
        'left 0 listing(s) outside the target key; fix unreadable rows or confirm the current key and rerun',
      );
      expect(output).toEqual([
        ...(dryRun
          ? [
              'key_version=v1 active=1 closed=1',
              'key_version=v2 active=0 closed=0',
            ]
          : []),
        JSON.stringify({
          event: 'undeliverable_recipient_rekey',
          status: 'failed',
          target_key_id: 'v2',
          scanned: 1,
          rekeyed: 0,
          changed: 0,
          duplicate_active: 0,
          duplicate_active_ids: [],
          unreadable: 1,
          dry_run: dryRun,
          remaining: 0,
        }),
      ]);
      expect(
        subject.calls.some((call) => call['operation'] === 'rekeyActive'),
      ).toBe(false);
    },
  );

  it('fails the run when listings remain outside the target key', async () => {
    const subject = repository();
    subject.rekeyActive = async (input) => {
      subject.calls.push({ operation: 'rekeyActive', ...input });
      return 'changed';
    };
    await expect(
      runUndeliverableRecipientRekeyCommand({
        databaseUrl: 'postgres://unused',
        toKey: 'v2',
        dryRun: false,
        repository: subject,
        emit: () => undefined,
      }),
    ).rejects.toThrow('left 1 listing(s) outside the target key');
  });

  it('fails the run after an interruption and reports the counts gathered so far', async () => {
    const subject = repository();
    subject.rekeyActive = async () => {
      throw new Error('connection lost');
    };
    const output: string[] = [];
    await expect(
      runUndeliverableRecipientRekeyCommand({
        databaseUrl: 'postgres://unused',
        toKey: 'v2',
        dryRun: false,
        repository: subject,
        emit: (line) => output.push(line),
      }),
    ).rejects.toThrow('interrupted after 1 listing(s); rerun to resume');
    expect(output).toEqual([
      JSON.stringify({
        event: 'undeliverable_recipient_rekey',
        status: 'incomplete',
        target_key_id: 'v2',
        scanned: 1,
        rekeyed: 0,
        changed: 0,
        duplicate_active: 0,
        duplicate_active_ids: [],
        unreadable: 0,
        dry_run: false,
      }),
    ]);
  });

  it('reports references per key version on dry-run without writing', async () => {
    const subject = repository();
    const output: string[] = [];
    await runUndeliverableRecipientRekeyCommand({
      databaseUrl: 'postgres://unused',
      toKey: 'v2',
      dryRun: true,
      repository: subject,
      emit: (line) => output.push(line),
    });
    expect(output[0]).toBe('key_version=v1 active=1 closed=1');
    expect(output.join('\n')).toContain('"status":"preview"');
    expect(
      subject.calls.some((call) => call['operation'] === 'rekeyActive'),
    ).toBe(false);
  });

  it('prints address=<unavailable> for a closed row it cannot decrypt and still fails an active row', async () => {
    const closed = repository();
    closed.decrypt = () => {
      throw new Error('unavailable');
    };
    closed.list = async () => ({
      rows: [
        {
          id: 'urc_01J00000000000000000000001',
          address_ciphertext: 'sealed',
          reason: 'hard_bounce',
          first_event_at: new Date('2026-12-01T00:00:00Z'),
          last_event_at: new Date('2026-12-02T00:00:00Z'),
          event_count: '1',
          created_at: new Date('2026-12-01T00:00:00Z'),
          removed_at: new Date('2026-12-03T00:00:00Z'),
          removed_reason: 'lost',
          removed_request_id: 'req_1',
          removed_actor_source: 'self_declared_operator',
        },
      ],
    });
    const closedOutput: string[] = [];
    await runUndeliverableRecipientListCommand({
      databaseUrl: 'postgres://unused',
      status: 'removed',
      limit: 100,
      repository: closed,
      emit: (line) => closedOutput.push(line),
    });
    expect(closedOutput[0]).toContain('address=<unavailable>');

    const active = repository();
    active.decrypt = () => {
      throw new Error('unavailable');
    };
    await expect(
      runUndeliverableRecipientListCommand({
        databaseUrl: 'postgres://unused',
        status: 'active',
        limit: 100,
        repository: active,
        emit: () => undefined,
      }),
    ).rejects.toThrow('unavailable');
  });
});
