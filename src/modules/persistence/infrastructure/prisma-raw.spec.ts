import {
  type PostgresRawParameter,
  type PostgresRawRow,
  executeRaw,
  isRowlessWrite,
  normalizeRawRows,
  postgresError,
  queryRawRows,
  runGuardedTransaction,
} from './prisma-raw';
import type { PrismaTransactionClient } from './prisma-runtime';

import { deferred } from '../../../../test/support/runtime/prisma-client-fake';

function fakeTransaction(all: () => Promise<readonly PostgresRawRow[]>) {
  const allMock = jest.fn(all);
  const query = jest.fn(async () => []);
  const collection = { all: allMock };
  const model = { where: jest.fn(() => collection) };
  const transaction = Object.assign(
    Object.create(null) as PrismaTransactionClient,
    {
      orm: { public: { ApiKey: model } },
      query,
    },
  );
  return { transaction, all: allMock, query };
}

const expired = () => new Error('handle expired');

describe('runGuardedTransaction', () => {
  it('keeps Prisma 8 raw SQL tag intact while guarding query execution', async () => {
    const plan = { kind: 'plan' };
    const sql = jest.fn(() => ({ returnsRow: () => ({ build: () => plan }) }));
    const raw = {};
    Object.defineProperty(raw, 'sql', { value: sql });
    const query = jest.fn(async () => []);
    const transaction = Object.assign(
      Object.create(null) as PrismaTransactionClient,
      { raw, query },
    );

    await expect(
      runGuardedTransaction(
        transaction,
        async (guarded) => {
          await guarded.query(
            guarded.raw.sql`SELECT 1`.returnsRow({ id: 'pg/int4@1' }).build(),
          );
        },
        { expired },
      ),
    ).resolves.toBeUndefined();

    expect(sql).toHaveBeenCalledTimes(1);
    expect(query).toHaveBeenCalledWith(plan);
  });

  it('rejects a model delegate call made after the callback settled', async () => {
    const { transaction, all } = fakeTransaction(async () => []);

    const handle = await runGuardedTransaction(
      transaction,
      async (guarded) => guarded,
      { expired },
    );

    expect(() => handle.orm.public.ApiKey.where({ id: 'key_1' }).all()).toThrow(
      'handle expired',
    );
    expect(all).not.toHaveBeenCalled();
  });

  it('rejects a raw call made after the callback settled', async () => {
    const { transaction, query } = fakeTransaction(async () => []);

    const handle = await runGuardedTransaction(
      transaction,
      async (guarded) => guarded,
      { expired },
    );

    expect(() => handle.query({} as never)).toThrow('handle expired');
    expect(query).not.toHaveBeenCalled();
  });

  it('drains a model delegate call the callback left in flight', async () => {
    const started = deferred<void>();
    const result = deferred<readonly PostgresRawRow[]>();
    const { transaction } = fakeTransaction(async () => {
      started.resolve();
      return result.promise;
    });

    let settled = false;
    const running = runGuardedTransaction(
      transaction,
      async (guarded) => {
        void guarded.orm.public.ApiKey.where({ id: 'key_1' }).all();
      },
      { expired },
    ).then((value) => {
      settled = true;
      return value;
    });
    await started.promise;
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(settled).toBe(false);

    result.resolve([]);
    await running;
    expect(settled).toBe(true);
  });

  it('keeps the callback error primary over a failed pending call', async () => {
    const callbackError = new Error('callback failed');
    const { transaction } = fakeTransaction(async () => {
      throw new Error('pending failed');
    });

    await expect(
      runGuardedTransaction(
        transaction,
        async (guarded) => {
          void guarded.orm.public.ApiKey.where({ id: 'key_1' }).all();
          throw callbackError;
        },
        { expired },
      ),
    ).rejects.toBe(callbackError);
  });

  it('translates the failure of a call the callback left unawaited', async () => {
    const { transaction } = fakeTransaction(async () => {
      throw new Error('raw failure');
    });

    await expect(
      runGuardedTransaction(
        transaction,
        async (guarded) => {
          void guarded.orm.public.ApiKey.where({ id: 'key_1' }).all();
        },
        { expired, mapFailure: () => new Error('translated') },
      ),
    ).rejects.toThrow('translated');
  });
});

describe('raw SQL helpers', () => {
  it('binds positional parameters without rewriting literals or comments', async () => {
    const plan = { kind: 'plan' };
    const returnsRow = jest.fn(() => ({ build: () => plan }));
    const sql = jest.fn(
      (_strings: TemplateStringsArray, ..._values: PostgresRawParameter[]) => ({
        returnsRow,
        affectedCount: jest.fn(),
      }),
    );
    const query = jest.fn(async () => [{ id: 'row_1' }]);
    const client = {
      raw: { sql },
      query,
    } as never;

    await expect(
      queryRawRows<{ id: string }>(
        client,
        `SELECT $2::text AS id, '$1' AS literal, $$ $3 $$ AS dollar
         /* $4 */ WHERE $1::text IS NOT NULL`,
        ['first', 'second'],
        { id: 'pg/text@1' },
      ),
    ).resolves.toEqual([{ id: 'row_1' }]);

    const [strings, ...values] = sql.mock.calls[0] ?? [];
    const expectedStrings = [
      'SELECT ',
      "::text AS id, '$1' AS literal, $$ $3 $$ AS dollar\n         /* $4 */ WHERE ",
      '::text IS NOT NULL',
    ];
    expect(Array.from(strings ?? [])).toEqual(expectedStrings);
    expect(Array.from(strings?.raw ?? [])).toEqual(expectedStrings);
    expect(values).toEqual(['second', 'first']);
    expect(returnsRow).toHaveBeenCalledWith({ id: 'pg/text@1' });
    expect(query).toHaveBeenCalledWith(plan);
  });

  it('uses Prisma 8 execute for rowless writes', async () => {
    const plan = { kind: 'write' };
    const affectedCount = jest.fn(() => ({ build: () => plan }));
    const sql = jest.fn(() => ({ affectedCount }));
    const execute = jest.fn(async () => ({ affectedRows: 2 }));
    const client = {
      raw: { sql },
      execute,
    } as never;

    await expect(
      executeRaw(client, 'DELETE FROM user_avatars WHERE id = $1', ['av_1']),
    ).resolves.toBe(2);
    expect(affectedCount).toHaveBeenCalledTimes(1);
    expect(execute).toHaveBeenCalledWith(plan);
  });

  it('binds Date and text-array values with their PostgreSQL codecs', async () => {
    const sql = jest.fn(
      (_strings: TemplateStringsArray, ..._values: PostgresRawParameter[]) => ({
        returnsRow: () => ({ build: () => ({}) }),
      }),
    );
    const client = { raw: { sql }, query: jest.fn(async () => []) } as never;

    await queryRawRows(
      client,
      'SELECT $1::timestamptz, $2::text[], $3::timestamptz[]',
      [
        new Date('2026-11-15T12:15:00.000Z'),
        ['internal,key', 'quoted"key'],
        [
          new Date('2026-11-16T12:15:00.000Z'),
          new Date('2026-11-17T12:15:00.000Z'),
        ],
      ],
      {},
    );

    expect(sql.mock.calls[0]?.[1]).toMatchObject({
      kind: 'param-ref',
      codec: { codecId: 'pg/timestamptz-date@1' },
    });
    expect(sql.mock.calls[0]?.[2]).toMatchObject({
      kind: 'param-ref',
      value: '{"internal,key","quoted\\"key"}',
      codec: { codecId: 'pg/text@1' },
    });
    expect(sql.mock.calls[0]?.[3]).toMatchObject({
      kind: 'param-ref',
      value: '{"2026-11-16T12:15:00.000Z","2026-11-17T12:15:00.000Z"}',
      codec: { codecId: 'pg/text@1' },
    });
  });

  it('routes DML without RETURNING to the execute path', () => {
    expect(isRowlessWrite('UPDATE t SET a = $1')).toBe(true);
    expect(isRowlessWrite('  insert into t values ($1)')).toBe(true);
    expect(isRowlessWrite('UPDATE t SET a = $1 RETURNING id')).toBe(false);
    expect(isRowlessWrite('SELECT 1')).toBe(false);
  });

  it('maps bigint and Uint8Array back to pg types', () => {
    const rows = normalizeRawRows([
      { count: 9_007_199_254_740_993n, bytes: new Uint8Array([1, 2]) },
    ]);

    expect(rows[0]?.count).toBe('9007199254740993');
    expect(Buffer.isBuffer(rows[0]?.bytes)).toBe(true);
  });

  it('surfaces the SQLSTATE of a wrapped driver error', () => {
    const wrapped = {
      meta: {
        driverAdapterError: {
          cause: { originalCode: '23505', originalMessage: 'duplicate' },
        },
      },
    };

    expect(postgresError(wrapped)).toMatchObject({
      code: '23505',
      message: 'duplicate',
    });
    expect(postgresError('plain')).toBe('plain');
  });

  it('surfaces a Prisma 8 SQLSTATE directly', () => {
    expect(
      postgresError({
        kind: 'sql_query',
        sqlState: '23505',
        message: 'duplicate',
      }),
    ).toMatchObject({ code: '23505', message: 'duplicate' });
  });

  it.each([
    ['P2002', '23505'],
    ['P2003', '23503'],
    ['P2034', '40001'],
  ])(
    'reports a model operation failure %s as SQLSTATE %s',
    (prisma, sqlstate) => {
      const failure = { code: prisma, meta: { modelName: 'WebSession' } };

      expect(postgresError(failure)).toMatchObject({
        code: sqlstate,
        cause: failure,
      });
    },
  );

  it('leaves a Prisma error with no SQLSTATE equivalent as it was', () => {
    const failure = { code: 'P2025', meta: {} };

    expect(postgresError(failure)).toBe(failure);
  });
});
