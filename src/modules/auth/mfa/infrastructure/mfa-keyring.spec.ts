import { EnvelopeCipherError } from '@/modules/auth/email-delivery/application/ports/email-delivery-request.port';
import type { AuthMfaCipherPort } from '@/modules/auth/mfa/application/auth-mfa-repository.port';
import {
  readMfaKeyStatus,
  resealMfaFactors,
} from '@/modules/auth/mfa/application/mfa-keyring';
import {
  type MfaKeyReference,
  type MfaKeyedFactor,
  type MfaKeyringRepositoryPort,
} from '@/modules/auth/mfa/application/mfa-keyring.port';
import { AuthMfaCipher } from '@/modules/auth/mfa/infrastructure/auth-mfa-secret.cipher';

const OLD_KEY = Buffer.alloc(32, 1).toString('base64');
const NEW_KEY = Buffer.alloc(32, 2).toString('base64');

interface Row {
  readonly factorId: string;
  readonly userId: string;
  keyId: string;
  ciphertext: string;
  readonly status: 'pending' | 'enabled';
}

class FakeRepository implements MfaKeyringRepositoryPort {
  readonly rows = new Map<string, Row>();
  readonly listCalls: { afterFactorId: string; limit: number }[] = [];
  beforeReseal?: (rows: Map<string, Row>) => void;
  resealError: Error | undefined;
  countError: Error | undefined;

  constructor(
    rows: readonly Row[] = [],
    private readonly closeSpy = jest.fn(),
  ) {
    for (const row of rows) this.rows.set(row.factorId, row);
  }

  async close(): Promise<void> {
    await this.closeSpy();
  }

  async listFactorsOutsideKey(input: {
    readonly keyId: string;
    readonly afterFactorId: string;
    readonly limit: number;
  }): Promise<readonly MfaKeyedFactor[]> {
    this.listCalls.push({
      afterFactorId: input.afterFactorId,
      limit: input.limit,
    });
    return [...this.rows.values()]
      .filter(
        (row) =>
          row.keyId !== input.keyId && row.factorId > input.afterFactorId,
      )
      .sort((left, right) => left.factorId.localeCompare(right.factorId))
      .slice(0, input.limit)
      .map((row) => ({
        factorId: row.factorId,
        userId: row.userId,
        keyId: row.keyId,
        ciphertext: row.ciphertext,
      }));
  }

  async resealFactor(input: {
    readonly factorId: string;
    readonly sourceKeyId: string;
    readonly sourceCiphertext: string;
    readonly keyId: string;
    readonly ciphertext: string;
  }): Promise<boolean> {
    this.beforeReseal?.(this.rows);
    if (this.resealError !== undefined) throw this.resealError;
    const row = this.rows.get(input.factorId);
    if (
      row === undefined ||
      row.keyId !== input.sourceKeyId ||
      row.ciphertext !== input.sourceCiphertext
    ) {
      return false;
    }
    this.rows.set(input.factorId, {
      ...row,
      keyId: input.keyId,
      ciphertext: input.ciphertext,
    });
    return true;
  }

  async countFactorsOutsideKey(keyId: string): Promise<number> {
    if (this.countError !== undefined) throw this.countError;
    return [...this.rows.values()].filter((row) => row.keyId !== keyId).length;
  }

  async keyReferences(): Promise<readonly MfaKeyReference[]> {
    const counts = new Map<string, { pending: number; enabled: number }>();
    for (const row of this.rows.values()) {
      const entry = counts.get(row.keyId) ?? { pending: 0, enabled: 0 };
      entry[row.status] += 1;
      counts.set(row.keyId, entry);
    }
    return [...counts].map(([keyId, entry]) => ({ keyId, ...entry }));
  }
}

class FailingCipher implements AuthMfaCipherPort {
  readonly currentKeyId = 'new';
  readonly keyIds = ['old', 'new'];

  encrypt(): { keyId: string; ciphertext: string } {
    throw new Error('unused');
  }

  decrypt(): string {
    throw new EnvelopeCipherError(
      'unreadable',
      'Auth MFA ciphertext is invalid',
    );
  }
}

function cipher(): AuthMfaCipherPort {
  return new AuthMfaCipher({
    currentKeyId: 'new',
    keys: { old: OLD_KEY, new: NEW_KEY },
  });
}

function oldCipher(): AuthMfaCipherPort {
  return new AuthMfaCipher({ currentKeyId: 'old', keys: { old: OLD_KEY } });
}

function seedRows(
  count: number,
  status: 'pending' | 'enabled' = 'enabled',
): Row[] {
  return Array.from({ length: count }, (_, index) =>
    sealedRow(
      oldCipher(),
      `mfa_${String(index).padStart(4, '0')}`,
      `usr_${String(index).padStart(4, '0')}`,
      status,
    ),
  );
}

function sealedRow(
  source: AuthMfaCipherPort,
  factorId: string,
  userId: string,
  status: 'pending' | 'enabled' = 'enabled',
  keyId = 'old',
): Row {
  return {
    factorId,
    userId,
    keyId,
    ciphertext: source.encrypt(`secret-${factorId}`, {
      userId,
      factorId,
    }).ciphertext,
    status,
  };
}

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
