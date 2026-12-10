import { resealMfaFactors } from '@/modules/auth/mfa/application/mfa-keyring';

import {
  FailingCipher,
  FakeRepository,
  cipher,
  oldCipher,
  sealedRow,
  seedRows,
} from '../../../../../test/support/auth/mfa-keyring.spec-support';

describe('MFA keyring rotation', () => {
  it('refuses a target other than the loaded current key', async () => {
    const outcome = await resealMfaFactors({
      repository: new FakeRepository(),
      cipher: cipher(),
      targetKeyId: 'old',
    });
    expect(outcome).toEqual({ kind: 'refused', currentKeyId: 'new' });
  });

  it('re-seals pending and enabled factors in bounded batches and preserves the seed', async () => {
    const source = cipher();
    const repository = new FakeRepository([
      ...seedRows(4),
      sealedRow(oldCipher(), 'mfa_pending', 'usr_pending', 'pending'),
    ]);
    const outcome = await resealMfaFactors({
      repository,
      cipher: source,
      targetKeyId: 'new',
      batchSize: 2,
    });

    expect(outcome).toEqual({
      kind: 'completed',
      summary: {
        targetKeyId: 'new',
        scanned: 5,
        resealed: 5,
        changed: 0,
        unreadable: 0,
        remaining: 0,
        dryRun: false,
      },
    });
    expect(repository.listCalls.length).toBeGreaterThan(2);
    for (const row of repository.rows.values()) {
      expect(row.keyId).toBe('new');
      expect(
        source.decrypt(row.keyId, row.ciphertext, {
          userId: row.userId,
          factorId: row.factorId,
        }),
      ).toBe(`secret-${row.factorId}`);
    }
  });

  it('is a no-op on a second run', async () => {
    const source = cipher();
    const repository = new FakeRepository(seedRows(2));
    await resealMfaFactors({
      repository,
      cipher: source,
      targetKeyId: 'new',
    });
    const second = await resealMfaFactors({
      repository,
      cipher: source,
      targetKeyId: 'new',
    });
    expect(second).toMatchObject({
      kind: 'completed',
      summary: { scanned: 0, resealed: 0, remaining: 0 },
    });
  });

  it('counts unreadable rows, leaves them in place, and reports them as remaining', async () => {
    const repository = new FakeRepository(seedRows(2));
    const outcome = await resealMfaFactors({
      repository,
      cipher: new FailingCipher(),
      targetKeyId: 'new',
    });
    expect(outcome).toMatchObject({
      kind: 'completed',
      summary: {
        scanned: 2,
        resealed: 0,
        unreadable: 2,
        remaining: 2,
      },
    });
  });

  it('never overwrites a factor removed or replaced after the worker read it', async () => {
    const source = cipher();
    const repository = new FakeRepository(seedRows(1));
    repository.beforeReseal = (rows) => {
      rows.delete('mfa_0000');
    };
    const outcome = await resealMfaFactors({
      repository,
      cipher: source,
      targetKeyId: 'new',
    });
    expect(outcome).toMatchObject({
      kind: 'completed',
      summary: { resealed: 0, changed: 1, remaining: 0 },
    });
    expect(repository.rows.size).toBe(0);
  });

  it('counts a row another worker re-sealed first as changed, not overwritten', async () => {
    const source = cipher();
    const repository = new FakeRepository(seedRows(1));
    repository.beforeReseal = (rows) => {
      const row = rows.get('mfa_0000');
      if (row !== undefined) {
        rows.set('mfa_0000', {
          ...row,
          keyId: 'newer',
          ciphertext: 'other-worker',
        });
      }
    };
    const outcome = await resealMfaFactors({
      repository,
      cipher: source,
      targetKeyId: 'new',
    });
    expect(outcome).toMatchObject({
      kind: 'completed',
      summary: { resealed: 0, changed: 1 },
    });
    expect(repository.rows.get('mfa_0000')?.ciphertext).toBe('other-worker');
  });

  it('reports partial counts when it crashes between sealing and persistence, then resumes', async () => {
    const source = cipher();
    const repository = new FakeRepository(seedRows(2));
    repository.resealError = new Error('connection lost');

    await expect(
      resealMfaFactors({ repository, cipher: source, targetKeyId: 'new' }),
    ).resolves.toMatchObject({
      kind: 'interrupted',
      summary: { scanned: 1, resealed: 0, changed: 0, unreadable: 0 },
    });
    expect(
      [...repository.rows.values()].every((row) => row.keyId === 'old'),
    ).toBe(true);

    repository.resealError = undefined;
    await expect(
      resealMfaFactors({ repository, cipher: source, targetKeyId: 'new' }),
    ).resolves.toMatchObject({
      kind: 'completed',
      summary: { resealed: 2, remaining: 0 },
    });
  });

  it('writes nothing in a dry run', async () => {
    const source = cipher();
    const repository = new FakeRepository(seedRows(2));
    const outcome = await resealMfaFactors({
      repository,
      cipher: source,
      targetKeyId: 'new',
      dryRun: true,
    });
    expect(outcome).toMatchObject({
      kind: 'completed',
      summary: { scanned: 2, resealed: 0, remaining: 2, dryRun: true },
    });
    expect(
      [...repository.rows.values()].every((row) => row.keyId === 'old'),
    ).toBe(true);
  });
});
