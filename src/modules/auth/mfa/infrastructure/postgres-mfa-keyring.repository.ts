import type {
  MfaKeyReference,
  MfaKeyedFactor,
  MfaKeyringRepositoryPort,
} from '@/modules/auth/mfa/application/mfa-keyring.port';
import {
  type AuthRepositoryClient,
  authQueryRows,
} from '@/modules/auth/shared/infrastructure/persistence/auth-prisma';
import { and } from '@prisma/orm-postgres/orm-client';

type ClosableClient = AuthRepositoryClient & {
  readonly close?: () => Promise<void>;
};

export class PostgresMfaKeyringRepository implements MfaKeyringRepositoryPort {
  constructor(private readonly client: ClosableClient) {}

  async close(): Promise<void> {
    await this.client.close();
  }

  async listFactorsOutsideKey(input: {
    readonly keyId: string;
    readonly afterFactorId: string;
    readonly limit: number;
  }): Promise<readonly MfaKeyedFactor[]> {
    return authQueryRows<{
      factor_id: string;
      user_account_id: string;
      secret_key_id: string;
      secret_ciphertext: string;
    }>(
      this.client,
      `SELECT factor_id, user_account_id, secret_key_id, secret_ciphertext
       FROM user_mfa_factors
       WHERE secret_key_id <> $1
         AND status IN ('pending', 'enabled')
         AND factor_id > $2
       ORDER BY factor_id
       LIMIT $3`,
      [input.keyId, input.afterFactorId, input.limit],
      {
        factor_id: 'pg/text@1',
        user_account_id: 'pg/text@1',
        secret_key_id: 'pg/text@1',
        secret_ciphertext: 'pg/text@1',
      },
    ).then((rows) =>
      rows.map((row) => ({
        factorId: row.factor_id,
        userId: row.user_account_id,
        keyId: row.secret_key_id,
        ciphertext: row.secret_ciphertext,
      })),
    );
  }

  async resealFactor(input: {
    readonly factorId: string;
    readonly sourceKeyId: string;
    readonly sourceCiphertext: string;
    readonly keyId: string;
    readonly ciphertext: string;
  }): Promise<boolean> {
    const replaced = await this.client.orm.public.UserMfaFactor.where((f) =>
      and(
        f.factorId.eq(input.factorId),
        f.secretKeyId.eq(input.sourceKeyId),
        f.secretCiphertext.eq(input.sourceCiphertext),
        f.status.in(['pending', 'enabled']),
      ),
    ).updateAndCount({
      secretKeyId: input.keyId,
      secretCiphertext: input.ciphertext,
    });
    return replaced === 1;
  }

  async countFactorsOutsideKey(keyId: string): Promise<number> {
    const [row] = await authQueryRows<{ count: number }>(
      this.client,
      `SELECT count(*)::int AS count
       FROM user_mfa_factors
       WHERE secret_key_id <> $1 AND status IN ('pending', 'enabled')`,
      [keyId],
      { count: 'pg/int4@1' },
    );
    return row?.count ?? 0;
  }

  async keyReferences(): Promise<readonly MfaKeyReference[]> {
    const rows = await authQueryRows<{
      secret_key_id: string;
      status: string;
      count: number;
    }>(
      this.client,
      `SELECT secret_key_id, status, count(*)::int AS count
       FROM user_mfa_factors
       WHERE status IN ('pending', 'enabled')
       GROUP BY secret_key_id, status`,
      [],
      {
        secret_key_id: 'pg/text@1',
        status: 'pg/text@1',
        count: 'pg/int4@1',
      },
    );
    const references = new Map<string, { pending: number; enabled: number }>();
    for (const row of rows) {
      const current = references.get(row.secret_key_id) ?? {
        pending: 0,
        enabled: 0,
      };
      if (row.status === 'pending') current.pending += row.count;
      if (row.status === 'enabled') current.enabled += row.count;
      references.set(row.secret_key_id, current);
    }
    return [...references].map(([keyId, counts]) => ({
      keyId,
      pending: counts.pending,
      enabled: counts.enabled,
    }));
  }
}
