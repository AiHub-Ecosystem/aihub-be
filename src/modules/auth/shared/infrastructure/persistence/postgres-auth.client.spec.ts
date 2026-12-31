import { Buffer } from 'node:buffer';
import { BigNumber } from '@prisma/orm-postgres/runtime';

import type {
  PostgresRawParameter,
  PostgresRawRow,
} from '@/modules/persistence/persistence.module';
import { CONTROL_PLANE_TRANSACTION_OPTIONS } from '@/modules/persistence/public/prisma-transaction-options';

import {
  deferred,
  fakePrismaClient,
} from '../../../../../../test/support/runtime/prisma-client-fake';

import {
  type AuthTransactionClient,
  authQueryRows,
  authTransaction,
} from './auth-prisma';

function authClient(
  query: (
    ...args: PostgresRawParameter[]
  ) => Promise<readonly PostgresRawRow[]>,
) {
  return fakePrismaClient(query, async () => 1);
}

function leavePendingQuery(transaction: AuthTransactionClient): void {
  void authQueryRows(transaction, 'SELECT pending', [], {
    pending: 'pg/text@1',
  });
}

describe('Auth transaction lifetime on Prisma', () => {
  it('rejects an expired handle before the driver receives another query', async () => {
    const { client, queryRaw, transaction } = authClient(async () => [
      { value: 42 },
    ]);

    const expiredHandle = await authTransaction(client, async (handle) => {
      await expect(
        authQueryRows<{ value: number }>(handle, 'SELECT value', [], {
          value: 'pg/int4@1',
        }),
      ).resolves.toEqual([{ value: 42 }]);
      return handle;
    });

    const callsAtCallbackEnd = queryRaw.mock.calls.length;
    await expect(
      authQueryRows(expiredHandle, 'SELECT late', [], { late: 'pg/text@1' }),
    ).rejects.toThrow('Auth transaction is no longer active');

    expect(queryRaw).toHaveBeenCalledTimes(callsAtCallbackEnd);
    expect(transaction).toHaveBeenCalledWith(
      expect.any(Function),
      CONTROL_PLANE_TRANSACTION_OPTIONS,
    );
  });

  it('drains in-flight calls before Prisma can commit', async () => {
    const queryStarted = deferred<void>();
    const queryResult = deferred<readonly PostgresRawRow[]>();
    const { client, outcome } = authClient(async () => {
      queryStarted.resolve();
      return queryResult.promise;
    });

    const running = authTransaction(client, async (transaction) => {
      leavePendingQuery(transaction);
    });
    await queryStarted.promise;
    await new Promise<void>((resolve) => setImmediate(resolve));

    expect(outcome()).toBeUndefined();

    queryResult.resolve([]);
    await expect(running).resolves.toBeUndefined();
    expect(outcome()).toBe('committed');
  });

  it('keeps the callback error primary while pending calls drain before rollback', async () => {
    const callbackError = new Error('callback failed');
    const queryStarted = deferred<void>();
    const queryResult = deferred<readonly PostgresRawRow[]>();
    const { client, outcome } = authClient(async () => {
      queryStarted.resolve();
      return queryResult.promise;
    });

    const running = authTransaction(client, async (transaction) => {
      leavePendingQuery(transaction);
      throw callbackError;
    });
    await queryStarted.promise;
    await new Promise<void>((resolve) => setImmediate(resolve));

    expect(outcome()).toBeUndefined();

    queryResult.reject(new Error('pending query failed'));
    await expect(running).rejects.toBe(callbackError);
    expect(outcome()).toBe('rolled back');
  });

  it('rolls back when a callback leaves a failed query unawaited', async () => {
    const queryError = new Error('query failed');
    const { client, outcome } = authClient(async () => {
      throw queryError;
    });

    await expect(
      authTransaction(client, async (transaction) => {
        void authQueryRows(transaction, 'SELECT forgotten', [], {
          forgotten: 'pg/text@1',
        });
      }),
    ).rejects.toBe(queryError);
    expect(outcome()).toBe('rolled back');
  });

  it('uses Prisma execute for DML without returning rows', async () => {
    const { client, queryRaw, executeRaw } = authClient(async () => []);

    await expect(
      authQueryRows(client, 'UPDATE web_sessions SET revoked_at = $1', [
        new Date(),
      ]),
    ).resolves.toEqual([]);

    expect(queryRaw).not.toHaveBeenCalled();
    expect(executeRaw).toHaveBeenCalledTimes(1);
  });

  it('preserves the PostgreSQL SQLSTATE from Prisma adapter errors', async () => {
    const adapterError = {
      code: 'P2010',
      meta: {
        driverAdapterError: {
          cause: {
            originalCode: '23505',
            originalMessage: 'duplicate key',
          },
        },
      },
    };
    const { client } = authClient(async () => {
      throw adapterError;
    });

    await expect(
      authQueryRows(client, 'SELECT duplicate', [], {
        duplicate: 'pg/text@1',
      }),
    ).rejects.toMatchObject({
      code: '23505',
      message: 'duplicate key',
      cause: adapterError,
    });
  });

  it('maps raw values back to the PostgreSQL client types', async () => {
    const createdAt = new Date('2026-10-11T00:00:00.000Z');
    const bytes = new Uint8Array([1, 2, 3]);
    const { client } = authClient(async () => [
      {
        largeNumber: 9_007_199_254_740_993n,
        preciseNumber: new BigNumber('12.3400'),
        binary: bytes,
        createdAt,
      },
    ]);

    const rows = await authQueryRows(client, 'SELECT mapped values', [], {
      largeNumber: 'pg/int8@1',
      preciseNumber: 'pg/numeric@1',
      binary: 'pg/bytea@1',
      createdAt: 'pg/timestamptz-date@1',
    });

    expect(rows).toEqual([
      {
        largeNumber: '9007199254740993',
        preciseNumber: '12.34',
        binary: Buffer.from(bytes),
        createdAt,
      },
    ]);
    expect(Buffer.isBuffer(rows[0]?.['binary'])).toBe(true);
  });
});
