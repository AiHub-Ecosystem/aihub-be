import { AuthMfaCipher } from '@/modules/auth/mfa/infrastructure/auth-mfa-secret.cipher';
import type {
  MfaKeyReference,
  MfaKeyedFactor,
  MfaKeyringRepositoryPort,
} from '@/modules/auth/public/mfa-keyring';
import { runMfaKeyStatusCommand, runMfaResealCommand } from './mfa-keyring';

const OLD_KEY = Buffer.alloc(32, 3).toString('base64');
const NEW_KEY = Buffer.alloc(32, 4).toString('base64');

function cipher(): AuthMfaCipher {
  return new AuthMfaCipher({
    currentKeyId: 'new',
    keys: { old: OLD_KEY, new: NEW_KEY },
  });
}

class FakeRepository implements MfaKeyringRepositoryPort {
  rows: { factorId: string; keyId: string; ciphertext: string }[];
  closeCalls = 0;

  constructor() {
    const sealed = new AuthMfaCipher({
      currentKeyId: 'old',
      keys: { old: OLD_KEY },
    }).encrypt('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ', {
      userId: 'usr_a',
      factorId: 'mfa_a',
    });
    this.rows = [
      { factorId: 'mfa_a', keyId: sealed.keyId, ciphertext: sealed.ciphertext },
    ];
  }

  async close(): Promise<void> {
    this.closeCalls += 1;
  }

  async listFactorsOutsideKey(input: {
    readonly keyId: string;
    readonly afterFactorId: string;
    readonly limit: number;
  }): Promise<readonly MfaKeyedFactor[]> {
    return this.rows
      .filter(
        (row) =>
          row.keyId !== input.keyId && row.factorId > input.afterFactorId,
      )
      .slice(0, input.limit)
      .map((row) => ({
        factorId: row.factorId,
        userId: 'usr_a',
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
    const row = this.rows.find(
      (candidate) =>
        candidate.factorId === input.factorId &&
        candidate.keyId === input.sourceKeyId &&
        candidate.ciphertext === input.sourceCiphertext,
    );
    if (row === undefined) return false;
    row.keyId = input.keyId;
    row.ciphertext = input.ciphertext;
    return true;
  }

  async countFactorsOutsideKey(keyId: string): Promise<number> {
    return this.rows.filter((row) => row.keyId !== keyId).length;
  }

  async keyReferences(): Promise<readonly MfaKeyReference[]> {
    return [
      { keyId: 'old', pending: 0, enabled: 1 },
      { keyId: 'gone', pending: 0, enabled: 1 },
    ];
  }
}

describe('mfa:reseal CLI', () => {
  it('re-seals under the current key and emits one summary line without the seed', async () => {
    const repository = new FakeRepository();
    const lines: string[] = [];
    const outcome = await runMfaResealCommand({
      databaseUrl: '',
      targetKeyId: 'new',
      repository,
      cipher: cipher(),
      emit: (line) => lines.push(line),
    });

    expect(outcome).toMatchObject({
      kind: 'completed',
      summary: { resealed: 1, remaining: 0 },
    });
    expect(lines).toHaveLength(1);
    const parsed: unknown = JSON.parse(lines[0] ?? 'null');
    expect(parsed).toMatchObject({
      event: 'mfa_reseal',
      status: 'ok',
      target_key_id: 'new',
      resealed: 1,
    });
    expect(lines[0]).not.toContain('GEZDGNBV');
    expect(repository.closeCalls).toBe(1);
  });

  it('reports a key that is not the current key and closes the repository', async () => {
    const repository = new FakeRepository();
    const lines: string[] = [];
    const operation = runMfaResealCommand({
      databaseUrl: '',
      targetKeyId: 'old',
      repository,
      cipher: cipher(),
      emit: (line) => lines.push(line),
    });

    await expect(operation).rejects.toThrow(
      '--target is not the loaded current key',
    );
    expect(lines).toHaveLength(0);
    expect(repository.closeCalls).toBe(1);
  });

  it('emits the failed summary before rejecting unreadable factors', async () => {
    const repository = new FakeRepository();
    const row = repository.rows[0];
    if (row === undefined) throw new Error('Missing test factor');
    row.ciphertext = 'unreadable';
    const lines: string[] = [];

    await expect(
      runMfaResealCommand({
        databaseUrl: '',
        targetKeyId: 'new',
        repository,
        cipher: cipher(),
        emit: (line) => lines.push(line),
      }),
    ).rejects.toThrow('left 1 factor(s) outside the target key');
    expect(JSON.parse(lines[0] ?? 'null')).toMatchObject({
      status: 'failed',
      unreadable: 1,
      remaining: 1,
    });
    expect(repository.closeCalls).toBe(1);
  });

  it('emits partial counts marked incomplete when the pass is interrupted', async () => {
    const repository = new FakeRepository();
    const list = repository.listFactorsOutsideKey.bind(repository);
    let calls = 0;
    repository.listFactorsOutsideKey = async (input) => {
      calls += 1;
      if (calls > 1) throw new Error('connection lost');
      return list(input);
    };
    const lines: string[] = [];

    await expect(
      runMfaResealCommand({
        databaseUrl: '',
        targetKeyId: 'new',
        repository,
        cipher: cipher(),
        emit: (line) => lines.push(line),
      }),
    ).rejects.toThrow('interrupted after 1 factor(s)');
    expect(JSON.parse(lines[0] ?? 'null')).toMatchObject({
      event: 'mfa_reseal',
      status: 'incomplete',
      scanned: 1,
      resealed: 1,
    });
    expect(repository.closeCalls).toBe(1);
  });
});

describe('mfa:key-status CLI', () => {
  it('reports references per key and marks an unloaded key', async () => {
    const lines: string[] = [];
    await runMfaKeyStatusCommand({
      databaseUrl: '',
      repository: new FakeRepository(),
      cipher: cipher(),
      emit: (line) => lines.push(line),
    });

    expect(JSON.parse(lines[0] ?? 'null')).toMatchObject({
      event: 'mfa_key_status',
      current_key_id: 'new',
      loaded_key_ids: ['old', 'new'],
      unloaded_reference_count: 1,
      keys: [
        { key_id: 'gone', loaded: false, pending: 0, enabled: 1 },
        { key_id: 'old', loaded: true, pending: 0, enabled: 1 },
      ],
    });
  });
});
