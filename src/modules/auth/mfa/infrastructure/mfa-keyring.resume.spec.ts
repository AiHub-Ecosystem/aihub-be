import {
  readMfaKeyStatus,
  resealMfaFactors,
} from '@/modules/auth/mfa/application/mfa-keyring';
import { AuthMfaCipher } from '@/modules/auth/mfa/infrastructure/auth-mfa-secret.cipher';

import {
  FakeRepository,
  NEW_KEY,
  OLD_KEY,
  cipher,
  sealedRow,
  seedRows,
} from '../../../../../test/support/auth/mfa-keyring.spec-support';

describe('MFA keyring rotation', () => {
  it('resumes after a crash following partial progress without rewriting committed rows', async () => {
    const repository = new FakeRepository(seedRows(3));
    let writes = 0;
    repository.beforeReseal = () => {
      writes += 1;
      if (writes === 2) throw new Error('worker stopped');
    };
    await expect(
      resealMfaFactors({ repository, cipher: cipher(), targetKeyId: 'new' }),
    ).resolves.toMatchObject({
      kind: 'interrupted',
      summary: { scanned: 2, resealed: 1, changed: 0, unreadable: 0 },
    });
    const firstCiphertext = repository.rows.get('mfa_0000')?.ciphertext;
    await expect(
      resealMfaFactors({ repository, cipher: cipher(), targetKeyId: 'new' }),
    ).resolves.toMatchObject({
      kind: 'completed',
      summary: { scanned: 2, resealed: 2, remaining: 0 },
    });
    expect(repository.rows.get('mfa_0000')?.ciphertext).toBe(firstCiphertext);
  });

  it.each([
    ['does not chase a further key switch during the run', false],
    [
      'does not re-seal a newer key that was loaded but unreferenced at start',
      true,
    ],
  ])('%s', async (_description, loadNewer) => {
    const repository = new FakeRepository(seedRows(2));
    const newer = new AuthMfaCipher({
      currentKeyId: 'newer',
      keys: {
        old: OLD_KEY,
        new: NEW_KEY,
        newer: Buffer.alloc(32, 3).toString('base64'),
      },
    });
    const current = new AuthMfaCipher({
      currentKeyId: 'new',
      keys: {
        old: OLD_KEY,
        new: NEW_KEY,
        ...(loadNewer ? { newer: Buffer.alloc(32, 3).toString('base64') } : {}),
      },
    });
    repository.beforeReseal = (rows) => {
      for (const row of rows.values()) {
        const sealed = newer.encrypt(
          newer.decrypt(row.keyId, row.ciphertext, row),
          row,
        );
        row.keyId = sealed.keyId;
        row.ciphertext = sealed.ciphertext;
      }
    };
    await expect(
      resealMfaFactors({
        repository,
        cipher: current,
        targetKeyId: 'new',
        batchSize: 1,
      }),
    ).resolves.toMatchObject({
      kind: 'completed',
      summary: { scanned: 1, resealed: 0, changed: 1, remaining: 2 },
    });
    expect(
      [...repository.rows.values()].every((row) => row.keyId === 'newer'),
    ).toBe(true);
    for (const row of repository.rows.values())
      expect(newer.decrypt(row.keyId, row.ciphertext, row)).toBe(
        `secret-${row.factorId}`,
      );
  });

  it('reports partial counts when the final reference count fails', async () => {
    const repository = new FakeRepository(seedRows(2));
    repository.countError = new Error('connection lost');

    await expect(
      resealMfaFactors({ repository, cipher: cipher(), targetKeyId: 'new' }),
    ).resolves.toMatchObject({
      kind: 'interrupted',
      summary: { scanned: 2, resealed: 2, changed: 0, unreadable: 0 },
    });
  });

  it.each([0, -1, 1001, 1.5])(
    'refuses invalid batch size %i',
    async (batchSize) => {
      await expect(
        resealMfaFactors({
          repository: new FakeRepository(),
          cipher: cipher(),
          targetKeyId: 'new',
          batchSize,
        }),
      ).rejects.toThrow('MFA reseal batch size is invalid');
    },
  );

  it('reports references per key and marks keys the loaded keyring lacks', async () => {
    const source = cipher();
    const repository = new FakeRepository([
      sealedRow(source, 'mfa_0000', 'usr_0000', 'enabled'),
      sealedRow(source, 'mfa_0001', 'usr_0001', 'enabled'),
      sealedRow(source, 'mfa_0002', 'usr_0002', 'pending'),
      sealedRow(source, 'mfa_0003', 'usr_0003', 'enabled', 'gone'),
    ]);
    const status = await readMfaKeyStatus({
      repository,
      cipher: new AuthMfaCipher({
        currentKeyId: 'new',
        keys: { old: OLD_KEY, new: NEW_KEY },
      }),
    });
    expect(status.currentKeyId).toBe('new');
    expect(status.loadedKeyIds).toEqual(['old', 'new']);
    expect(status.references).toEqual([
      { keyId: 'gone', enabled: 1, pending: 0, loaded: false },
      { keyId: 'old', enabled: 2, pending: 1, loaded: true },
    ]);
  });
});
