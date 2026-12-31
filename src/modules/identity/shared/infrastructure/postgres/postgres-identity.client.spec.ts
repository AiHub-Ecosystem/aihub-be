import { Buffer } from 'node:buffer';
import { BigNumber } from '@prisma/orm-postgres/runtime';

import { isRecord } from '@/common/is-record';
import type {
  PostgresRawParameter,
  PostgresRawRow,
  PrismaClient,
} from '@/modules/persistence/persistence.module';

import {
  deferred,
  fakePrismaClient,
} from '../../../../../../test/support/runtime/prisma-client-fake';

import {
  createIdentityTransactionRunner,
  identityRows,
  identityTransaction,
} from './postgres-identity.client';

afterEach(() => {
  jest.restoreAllMocks();
});

function identityClient(
  query: (
    ...args: PostgresRawParameter[]
  ) => Promise<readonly PostgresRawRow[]>,
  execute: (...args: PostgresRawParameter[]) => Promise<number> = async () => 0,
) {
  const fake = fakePrismaClient(query, execute);
  return {
    ...fake,
    client: createIdentityTransactionRunner(fake.client),
  };
}

function pendingIdentityQuery(callbackError?: Error) {
  const queryStarted = deferred<void>();
  const queryResult = deferred<readonly PostgresRawRow[]>();
  const { client, outcome } = identityClient(async () => {
    queryStarted.resolve();
    return queryResult.promise;
  });
  const transaction = client.transaction(async (handle) => {
    void identityRows(handle, 'SELECT pending', [], {
      pending: 'pg/text@1',
    }).catch(() => undefined);
    if (callbackError !== undefined) throw callbackError;
  });
  return { queryStarted, queryResult, outcome, transaction };
}

describe('Identity transaction lifetime on Prisma', () => {
  it('preserves an explicitly assigned close hook', async () => {
    const fake = fakePrismaClient(async () => []);
    const close = jest.fn(async () => undefined);
    const client = Object.assign(createIdentityTransactionRunner(fake.client), {
      close,
    });

    await client.close();

    expect(close).toHaveBeenCalledTimes(1);
  });

  it('does not initialize a deferred client when Nest probes its constructor', () => {
    const fake = fakePrismaClient(async () => []);
    const lazyClient = new Proxy(fake.client, {
      get(target, property, receiver) {
        if (property === 'constructor') {
          throw new Error('deferred Prisma client was initialized');
        }
        const value = Reflect.get(
          target,
          property,
          receiver,
        ) as PrismaClient[keyof PrismaClient];
        return value;
      },
    });

    expect(createIdentityTransactionRunner(lazyClient).constructor).toBe(
      Object,
    );
  });

  it('rejects an expired handle before the driver receives another query', async () => {
    const { client, queryRaw, transaction } = identityClient(async () => [
      { value: 42 },
    ]);

    const expiredHandle = await client.transaction(async (handle) => {
      await expect(
        identityRows(handle, 'SELECT value', [], { value: 'pg/int4@1' }),
      ).resolves.toEqual([{ value: 42 }]);
      return handle;
    });

    const callsAtCallbackEnd = queryRaw.mock.calls.length;
    await expect(
      identityRows(expiredHandle, 'SELECT late', [], { late: 'pg/text@1' }),
    ).rejects.toMatchObject({
      name: 'PostgresIdentityTransactionExpiredError',
      message: 'Identity transaction is no longer active',
    });

    expect(queryRaw).toHaveBeenCalledTimes(callsAtCallbackEnd);
    expect(transaction).toHaveBeenCalledWith(expect.any(Function), {
      timeout: 5_000,
    });
  });

  it('drains in-flight calls before Prisma can commit', async () => {
    const pending = pendingIdentityQuery();
    await pending.queryStarted.promise;
    await new Promise<void>((resolve) => setImmediate(resolve));

    expect(pending.outcome()).toBeUndefined();

    pending.queryResult.resolve([]);
    await expect(pending.transaction).resolves.toBeUndefined();
    expect(pending.outcome()).toBe('committed');
  });

  it('drains pending calls before rollback and keeps the callback error primary', async () => {
    const callbackError = new Error('callback failed');
    const pending = pendingIdentityQuery(callbackError);
    await pending.queryStarted.promise;
    await new Promise<void>((resolve) => setImmediate(resolve));

    expect(pending.outcome()).toBeUndefined();

    pending.queryResult.reject(new Error('pending query failed'));
    await expect(pending.transaction).rejects.toBe(callbackError);
    expect(pending.outcome()).toBe('rolled back');
  });

  it('rolls back when a callback leaves a failed query unawaited', async () => {
    const queryError = new Error('query failed');
    const { client, outcome } = identityClient(async () => {
      throw queryError;
    });

    await expect(
      client.transaction(async (handle) => {
        void identityRows(handle, 'SELECT forgotten', [], {
          forgotten: 'pg/text@1',
        }).catch(() => undefined);
      }),
    ).rejects.toBe(queryError);
    expect(outcome()).toBe('rolled back');
  });

  it('executes a no-result write on the caller transaction', async () => {
    const { client, queryRaw, executeRaw, outcome } = identityClient(
      async () => [],
    );

    await expect(
      client.transaction((handle) =>
        identityRows(
          handle,
          'INSERT INTO email_delivery_requests (id) VALUES ($1)',
          ['edr_01J00000000000000000000000'],
        ),
      ),
    ).resolves.toEqual([]);

    expect(executeRaw).toHaveBeenCalledTimes(1);
    expect(queryRaw).not.toHaveBeenCalled();
    expect(outcome()).toBe('committed');
  });

  it('maps raw values back to the PostgreSQL client types', async () => {
    const createdAt = new Date('2026-10-11T00:00:00.000Z');
    const bytes = new Uint8Array([1, 2, 3]);
    const { client } = identityClient(async () => [
      {
        largeNumber: 9_007_199_254_740_993n,
        preciseNumber: new BigNumber('12.3400'),
        binary: bytes,
        createdAt,
      },
    ]);

    const rows = await identityRows(client, 'SELECT mapped values', [], {
      largeNumber: 'pg/int8@1',
      preciseNumber: 'pg/numeric-bignumber@1',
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
    const firstRow = rows[0];
    if (!isRecord(firstRow)) {
      throw new Error('The raw query returned no row');
    }
    expect(Buffer.isBuffer(Reflect.get(firstRow, 'binary'))).toBe(true);
  });
});

describe('Organization-scoped identity transaction (#785)', () => {
  it('declares the Organization inside the transaction before any statement', async () => {
    const { client, queryRaw, transaction } = identityClient(async () => []);
    const order: string[] = [];
    queryRaw.mockImplementation(
      async (_sql: string, ..._values: PostgresRawParameter[]) => {
        order.push('set_config');
        return [];
      },
    );

    await identityTransaction(client, 'org_a', async () => {
      order.push('callback');
      return undefined;
    });

    expect(order).toEqual(['set_config', 'callback']);
    expect(queryRaw).toHaveBeenCalledWith(
      'SELECT set_config($1, $2, true)',
      'aihub.organization_id',
      'org_a',
    );
    expect(transaction).toHaveBeenCalledWith(expect.any(Function), {
      timeout: 5_000,
    });
  });

  it('keeps the unscoped form for pre-tenant and cross-Organization work', async () => {
    const { client, queryRaw } = identityClient(async () => []);

    await identityTransaction(client, async () => {
      await identityRows(client, 'SELECT 1 AS value', [], {
        value: 'pg/int4@1',
      });
    });

    expect(queryRaw).toHaveBeenCalledTimes(1);
    expect(queryRaw).toHaveBeenCalledWith('SELECT 1 AS value');
  });
});
