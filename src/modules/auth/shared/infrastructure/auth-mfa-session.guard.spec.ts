import type { MfaSessionProof } from '@/modules/auth/mfa/application/auth-mfa-repository.port';
import type { Prisma } from '@prisma-client/client';
import { authorizeMfaSession } from './auth-mfa-session.guard';

const USER_ID = 'usr_01J00000000000000000000000';
const FACTOR_ID = 'mfa_01J00000000000000000000000';
const NOW = new Date(0);

function transaction(rows: {
  readonly status: string;
  readonly factorId?: string;
  readonly consumedRecoveryCodes?: number;
}) {
  let lastTotpStep = -1n;
  const updateMany = jest.fn(async () => ({
    count: rows.consumedRecoveryCodes ?? 0,
  }));
  const executeRawUnsafe = jest.fn(async () => 1);
  const client = {
    $executeRawUnsafe: executeRawUnsafe,
    $queryRawUnsafe: jest.fn(async (text: string) => {
      if (text.includes('FROM user_accounts')) return [{ status: rows.status }];
      return rows.factorId === undefined ? [] : [{ factor_id: rows.factorId }];
    }),
    userMfaFactor: {
      async updateMany(input: {
        where: { factorId: string };
        data: { lastTotpStep: bigint };
      }) {
        if (
          input.where.factorId !== rows.factorId ||
          input.data.lastTotpStep <= lastTotpStep
        ) {
          return { count: 0 };
        }
        lastTotpStep = input.data.lastTotpStep;
        return { count: 1 };
      },
    },
    userMfaRecoveryCode: { updateMany },
  } as unknown as Prisma.TransactionClient;
  return { client, updateMany, executeRawUnsafe };
}

const totp = (factorId: string): MfaSessionProof => ({
  kind: 'totp',
  factorId,
  step: 1,
});
const recovery: MfaSessionProof = {
  kind: 'recovery',
  codeHash: 'a'.repeat(64),
};

describe('authorizeMfaSession', () => {
  it('refuses an account that is no longer active, whatever the proof', async () => {
    const { client } = transaction({ status: 'disabled', factorId: FACTOR_ID });

    await expect(
      authorizeMfaSession(client, USER_ID, totp(FACTOR_ID), NOW),
    ).resolves.toBeUndefined();
  });

  it('admits an account without a factor only when no proof is claimed', async () => {
    const { client } = transaction({ status: 'active' });

    await expect(
      authorizeMfaSession(client, USER_ID, undefined, NOW),
    ).resolves.toBeDefined();
    await expect(
      authorizeMfaSession(client, USER_ID, totp(FACTOR_ID), NOW),
    ).resolves.toBeUndefined();
  });

  it('refuses an account with an enabled factor and no proof', async () => {
    const { client } = transaction({ status: 'active', factorId: FACTOR_ID });

    await expect(
      authorizeMfaSession(client, USER_ID, undefined, NOW),
    ).resolves.toBeUndefined();
  });

  it('admits a TOTP proof only for the factor that is enabled now', async () => {
    const { client } = transaction({ status: 'active', factorId: FACTOR_ID });

    await expect(
      authorizeMfaSession(client, USER_ID, totp(FACTOR_ID), NOW),
    ).resolves.toBeDefined();
    // A proof made against a factor since removed and re-enrolled.
    await expect(
      authorizeMfaSession(
        client,
        USER_ID,
        totp('mfa_01J00000000000000000000099'),
        NOW,
      ),
    ).resolves.toBeUndefined();
  });

  it('spends a TOTP time step only once across session admissions', async () => {
    const { client } = transaction({ status: 'active', factorId: FACTOR_ID });
    const proof = totp(FACTOR_ID);

    await expect(
      authorizeMfaSession(client, USER_ID, proof, NOW),
    ).resolves.toBeDefined();
    await expect(
      authorizeMfaSession(client, USER_ID, proof, NOW),
    ).resolves.toBeUndefined();
  });

  it('admits a Recovery Code proof only when this transaction consumes the code', async () => {
    const unused = transaction({
      status: 'active',
      factorId: FACTOR_ID,
      consumedRecoveryCodes: 1,
    });
    await expect(
      authorizeMfaSession(unused.client, USER_ID, recovery, NOW),
    ).resolves.toBeDefined();
    expect(unused.updateMany).toHaveBeenCalledWith({
      where: {
        userAccountId: USER_ID,
        codeHash: 'a'.repeat(64),
        consumedAt: null,
      },
      data: { consumedAt: NOW },
    });
    expect(unused.executeRawUnsafe).toHaveBeenCalledTimes(1);
    const [sql, id, act, organizationId, userAccountId, state] = unused
      .executeRawUnsafe.mock.calls[0] as unknown as [
      string,
      string,
      string,
      string | null,
      string | null,
      string,
    ];
    expect(sql).toContain('INSERT INTO security_journal');
    expect(id).toMatch(/^sj_/);
    expect(act).toBe('mfa.recovery_code_consumed');
    expect(organizationId).toBeNull();
    expect(userAccountId).toBe(USER_ID);
    expect(JSON.parse(state)).toEqual({});

    const spent = transaction({ status: 'active', factorId: FACTOR_ID });
    await expect(
      authorizeMfaSession(spent.client, USER_ID, recovery, NOW),
    ).resolves.toBeUndefined();
    expect(spent.executeRawUnsafe).not.toHaveBeenCalled();
  });

  it('refuses a Recovery Code proof when the journal row cannot be written', async () => {
    const { client, executeRawUnsafe } = transaction({
      status: 'active',
      factorId: FACTOR_ID,
      consumedRecoveryCodes: 1,
    });
    executeRawUnsafe.mockRejectedValueOnce(new Error('journal unavailable'));

    await expect(
      authorizeMfaSession(client, USER_ID, recovery, NOW),
    ).rejects.toThrow('journal unavailable');
  });
});
