import {
  type PrismaClient,
  type PrismaTransactionClient,
  executeRaw,
  queryRawRows,
} from '@/modules/persistence/persistence.module';
import {
  type QueryFake,
  type QueryHandle,
  ScriptedPrisma,
  prismaFromLegacyUnsafe,
  prismaFromQueryFake,
} from './query-fake-client';

type RawParameter = Parameters<PrismaClient['query']>[0]['params'][number];
type TransactionOptions = Parameters<PrismaClient['transaction']>[1];

interface RecordingFake extends Omit<QueryFake, 'transaction'> {
  queries: Array<{ text: string; values: readonly RawParameter[] }>;
  transactionOptions: Array<TransactionOptions | undefined>;
  transaction<T>(
    callback: (handle: QueryHandle) => Promise<T>,
    options?: TransactionOptions,
  ): Promise<T>;
}

function recordingFake(): RecordingFake {
  const queries: Array<{ text: string; values: readonly RawParameter[] }> = [];
  const transactionOptions: Array<TransactionOptions | undefined> = [];
  const query = async (text: string, values: readonly RawParameter[]) => {
    queries.push({ text, values: [...values] });
    return [{ ok: true }];
  };
  return {
    queries,
    transactionOptions,
    query,
    transaction: async (callback, options) => {
      transactionOptions.push(options);
      return callback({ query });
    },
  };
}

describe('query-fake-client shared behavior', () => {
  it('adapts legacy unsafe fakes to Prisma 8 raw plans in and out of transactions', async () => {
    const query = jest.fn(async () => [{ id: 'key_1' }]);
    const execute = jest.fn(async () => 1);
    const legacy = {
      $queryRawUnsafe: query,
      $executeRawUnsafe: execute,
      transaction: async <T>(
        callback: (transaction: PrismaTransactionClient) => Promise<T>,
      ) => callback(legacy as object as PrismaTransactionClient),
    };
    const client = prismaFromLegacyUnsafe(legacy);

    await expect(
      queryRawRows(client, 'SELECT id FROM api_keys WHERE id = $1', ['key_1'], {
        id: 'pg/text@1',
      }),
    ).resolves.toEqual([{ id: 'key_1' }]);
    await expect(
      client.transaction(async (transaction) => {
        expect(transaction.invalidated).toBe(false);
        return executeRaw(
          transaction,
          'UPDATE api_keys SET revoked = true',
          [],
        );
      }),
    ).resolves.toBe(1);
    expect(query).toHaveBeenCalledWith(
      'SELECT id FROM api_keys WHERE id = $1',
      'key_1',
    );
    expect(execute).toHaveBeenCalledWith('UPDATE api_keys SET revoked = true');
  });

  it('adapts legacy model delegates to Prisma 8 model operations', async () => {
    const updateMany = jest.fn(async () => ({ count: 2 }));
    const count = jest.fn(async () => 3);
    const legacy = {
      userMfaFactor: { updateMany },
      sandboxDispatchReservation: { count },
    };
    const client = prismaFromLegacyUnsafe(legacy);

    await expect(
      client.orm.public.UserMfaFactor.where({
        factorId: 'factor_1',
      }).updateAndCount({ lastTotpStep: 2n }),
    ).resolves.toBe(2);
    await expect(
      client.orm.public.SandboxDispatchReservation.where((f, { fns }) =>
        fns.and(f.status.eq('reserved'), f.organizationId.in(['org_1'])),
      ).aggregate((aggregate) => ({ count: aggregate.count() })),
    ).resolves.toEqual({ count: 3 });

    expect(updateMany).toHaveBeenCalledWith({
      where: { factorId: 'factor_1' },
      data: { lastTotpStep: 2n },
    });
    expect(count).toHaveBeenCalledWith({
      where: {
        status: 'reserved',
        organizationId: { in: ['org_1'] },
      },
    });
  });

  it('adapts Prisma 8 upserts to legacy compound-key delegates', async () => {
    const upsert = jest.fn(async () => ({ id: 'membership_1' }));
    const client = prismaFromLegacyUnsafe({
      organizationMembership: { upsert },
    });

    await expect(
      client.orm.public.OrganizationMembership.upsert({
        conflictOn: ['organizationId', 'userAccountId'],
        create: {
          organizationId: 'org_acme',
          userAccountId: 'usr_owner',
          role: 'owner',
          status: 'active',
        },
        update: { role: 'owner', status: 'active' },
      }),
    ).resolves.toEqual({ id: 'membership_1' });

    expect(upsert).toHaveBeenCalledWith({
      where: {
        organizationId_userAccountId: {
          organizationId: 'org_acme',
          userAccountId: 'usr_owner',
        },
      },
      create: {
        organizationId: 'org_acme',
        userAccountId: 'usr_owner',
        role: 'owner',
        status: 'active',
      },
      update: { role: 'owner', status: 'active' },
    });
  });

  it('both bridges default rowless writes to one affected row', async () => {
    const fake = recordingFake();
    const viaFake = prismaFromQueryFake(fake);
    await expect(executeRaw(viaFake, 'UPDATE t SET a = $1', [1])).resolves.toBe(
      1,
    );

    const scripted = new ScriptedPrisma();
    await expect(
      executeRaw(scripted.client(), 'UPDATE t SET a = $1', [1]),
    ).resolves.toBe(1);
  });

  it('scripted override on ScriptedPrisma still wins over the default', async () => {
    const scripted = new ScriptedPrisma();
    scripted.outside = [0];
    await expect(
      executeRaw(scripted.client(), 'UPDATE t SET a = 1', []),
    ).resolves.toBe(0);
  });

  it('ScriptedPrisma keeps null as the default for a missing row', async () => {
    const scripted = new ScriptedPrisma();
    await expect(
      scripted.client().transaction((transaction) =>
        transaction.orm.public.BillingAdjustment.where({
          id: 'missing',
        }).first(),
      ),
    ).resolves.toBeNull();
  });

  it('ScriptedPrisma answers the bare clock read itself and scripts a query that only mentions it', async () => {
    const scripted = new ScriptedPrisma();
    scripted.outside = [[{ id: 'row' }]];
    const client = scripted.client();

    await expect(
      queryRawRows<{ now: Date }>(
        client,
        'SELECT clock_timestamp() AS now',
        [],
        { now: 'pg/timestamp-date@1' },
      ),
    ).resolves.toEqual([{ now: new Date('2026-09-19T00:00:00.000Z') }]);
    await expect(
      queryRawRows<{ id: string }>(
        client,
        'SELECT id FROM t WHERE expires_at > clock_timestamp()',
        [],
        { id: 'pg/text@1' },
      ),
    ).resolves.toEqual([{ id: 'row' }]);
  });

  it('both bridges record transaction options instead of dropping them', async () => {
    const fake = recordingFake();
    const viaFake = prismaFromQueryFake(fake);
    await viaFake.transaction(async () => 'ok', {
      timeout: 5000,
      isolationLevel: 'RepeatableRead',
    });

    const scripted = new ScriptedPrisma();
    await scripted.client().transaction(async () => 'ok', {
      timeout: 5000,
      isolationLevel: 'RepeatableRead',
    });

    expect(fake.transactionOptions).toEqual([
      expect.objectContaining({
        timeout: 5000,
        isolationLevel: 'RepeatableRead',
      }),
    ]);
    expect(scripted.transactionOptions).toEqual([
      { timeout: 5000, isolationLevel: 'RepeatableRead' },
    ]);
  });

  it('prismaFromQueryFake forwards transaction options through to the fake', async () => {
    const fake = recordingFake();
    const client = prismaFromQueryFake(fake);
    await client.transaction(async () => 'outer', {
      isolationLevel: 'RepeatableRead',
    });
    await client.transaction(async () => 'outer2', {
      isolationLevel: 'ReadCommitted',
    });
    expect(fake.transactionOptions).toEqual([
      { isolationLevel: 'RepeatableRead' },
      { isolationLevel: 'ReadCommitted' },
    ]);
  });
});
