import { EnvelopeCipherError } from '@/modules/auth/email-delivery/application/ports/email-delivery-request.port';
import type { AuthMfaCipherPort } from '@/modules/auth/mfa/application/auth-mfa-repository.port';
import {
  type MfaKeyReference,
  type MfaKeyedFactor,
  type MfaKeyringRepositoryPort,
} from '@/modules/auth/mfa/application/mfa-keyring.port';
import { AuthMfaCipher } from '@/modules/auth/mfa/infrastructure/auth-mfa-secret.cipher';

export const OLD_KEY = Buffer.alloc(32, 1).toString('base64');
export const NEW_KEY = Buffer.alloc(32, 2).toString('base64');

export interface Row {
  readonly factorId: string;
  readonly userId: string;
  keyId: string;
  ciphertext: string;
  readonly status: 'pending' | 'enabled';
}

export class FakeRepository implements MfaKeyringRepositoryPort {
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

export class FailingCipher implements AuthMfaCipherPort {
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

export function cipher(): AuthMfaCipherPort {
  return new AuthMfaCipher({
    currentKeyId: 'new',
    keys: { old: OLD_KEY, new: NEW_KEY },
  });
}

export function oldCipher(): AuthMfaCipherPort {
  return new AuthMfaCipher({ currentKeyId: 'old', keys: { old: OLD_KEY } });
}

export function seedRows(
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

export function sealedRow(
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
