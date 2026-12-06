import {
  type RekeyableListing,
  type UndeliverableRecipientRekeyRepository,
  rekeyUndeliverableRecipients,
} from './undeliverable-recipient-rekey';

function listing(id: string, keyVersion = 'v1'): RekeyableListing {
  return {
    id,
    keyVersion,
    addressCiphertext: `sealed-${id}`,
    addressHmac: `hmac-${id}`,
  };
}

function repository(
  rows: RekeyableListing[],
): UndeliverableRecipientRekeyRepository & { calls: string[] } {
  const calls: string[] = [];
  let remaining = [...rows];
  return {
    calls,
    keyReferences: async () => [
      { keyVersion: 'v1', active: rows.length, closed: 0 },
    ],
    listActiveOutsideKey: async (input) => {
      calls.push('list');
      return remaining
        .filter((row) => row.id > input.afterId)
        .slice(0, input.limit);
    },
    countActiveOutsideKey: async () => remaining.length,
    rekeyActive: async (input) => {
      calls.push(`rekey:${input.id}`);
      remaining = remaining.filter((row) => row.id !== input.id);
      return 'rekeyed';
    },
  };
}

const crypto = {
  decrypt: (ciphertext: string) => ciphertext.replace(/^sealed-/, ''),
  fingerprint: (address: string) => `hmac-for-${address}`,
  seal: (address: string) => `sealed-${address}`,
};

describe('Undeliverable Recipient rekey policy', () => {
  it('refuses a target that is not the current key without reading rows', async () => {
    const subject = repository([listing('urc_01')]);
    const outcome = await rekeyUndeliverableRecipients({
      repository: subject,
      currentKeyId: 'v2',
      toKey: 'v1',
      ...crypto,
    });
    expect(outcome).toEqual({ kind: 'refused', currentKeyId: 'v2' });
    expect(subject.calls).toEqual([]);
  });

  it('counts unreadable rows and duplicate active listings separately', async () => {
    const subject = repository([listing('urc_bad'), listing('urc_dup')]);
    subject.rekeyActive = async (input) => {
      if (input.id === 'urc_dup') return 'duplicate_active';
      throw new Error('must not be called for the unreadable row');
    };
    const outcome = await rekeyUndeliverableRecipients({
      repository: subject,
      currentKeyId: 'v2',
      toKey: 'v2',
      decrypt: (ciphertext) => {
        if (ciphertext === 'sealed-urc_bad') throw new Error('unreadable');
        return crypto.decrypt(ciphertext);
      },
      fingerprint: crypto.fingerprint,
      seal: crypto.seal,
    });
    expect(outcome.kind).toBe('completed');
    if (outcome.kind !== 'completed') throw new Error('unreachable');
    expect(outcome.summary).toMatchObject({
      scanned: 2,
      rekeyed: 0,
      unreadable: 1,
      duplicateActive: 1,
      duplicateActiveIds: ['urc_dup'],
      remaining: 2,
    });
  });

  it('reports partial counts and preserves the interruption cause', async () => {
    const subject = repository([listing('urc_01'), listing('urc_02')]);
    const cause = new Error('database interrupted');
    let calls = 0;
    subject.rekeyActive = async (_input) => {
      calls += 1;
      if (calls === 2) throw cause;
      return 'rekeyed';
    };
    const outcome = await rekeyUndeliverableRecipients({
      repository: subject,
      currentKeyId: 'v2',
      toKey: 'v2',
      ...crypto,
      batchSize: 1,
    });
    expect(outcome.kind).toBe('interrupted');
    if (outcome.kind !== 'interrupted') throw new Error('unreachable');
    expect(outcome.cause).toBe(cause);
    expect(outcome.summary).toMatchObject({ scanned: 2, rekeyed: 1 });
  });
});
