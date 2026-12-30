import type { PostgresRawParameter } from './prisma-raw';
import type { PrismaClient, PrismaTransactionClient } from './prisma-runtime';

import { organizationTransaction } from './organization-transaction';

function fakeClient() {
  type TransactionOptions = Parameters<PrismaClient['transaction']>[1];
  const query = jest.fn(async () => [{ set_config: 'org_a' }]);
  const rawSql = jest.fn(
    (strings: TemplateStringsArray, ...values: PostgresRawParameter[]) => ({
      returnsRow: jest.fn(() => ({
        build: () => ({ sql: strings.join('?'), values }),
      })),
    }),
  );
  let outcome: 'committed' | 'rolled back' | undefined;
  const transaction = jest.fn(
    async <Result>(
      callback: (client: PrismaTransactionClient) => Promise<Result>,
      _options?: TransactionOptions,
    ) => {
      try {
        const client = Object.assign(
          Object.create(null) as PrismaTransactionClient,
          { raw: { sql: rawSql }, query },
        );
        const result = await callback(client);
        outcome = 'committed';
        return result;
      } catch (error) {
        outcome = 'rolled back';
        throw error;
      }
    },
  );
  const client = Object.assign(Object.create(null) as PrismaClient, {
    transaction,
  });
  return { client, query, rawSql, transaction, outcome: () => outcome };
}

describe('organizationTransaction', () => {
  it('sets the Organization inside the transaction before the callback runs', async () => {
    const { client, query, rawSql, outcome } = fakeClient();
    const order: string[] = [];
    query.mockImplementation(async () => {
      order.push('set_config');
      return [{ set_config: 'org_a' }];
    });

    const result = await organizationTransaction(client, 'org_a', async () => {
      order.push('callback');
      return 42;
    });

    expect(result).toBe(42);
    expect(order).toEqual(['set_config', 'callback']);
    expect(rawSql).toHaveBeenCalledWith(
      expect.arrayContaining(['SELECT set_config(', ', ', ', true)']),
      'aihub.organization_id',
      'org_a',
    );
    expect(outcome()).toBe('committed');
  });

  it('rolls back and does not run the callback when the tenant setting fails', async () => {
    const { client, query, outcome } = fakeClient();
    query.mockImplementation(async () => {
      throw new Error('set_config failed');
    });
    const callback = jest.fn();

    await expect(
      organizationTransaction(client, 'org_a', callback),
    ).rejects.toThrow('set_config failed');
    expect(callback).not.toHaveBeenCalled();
    expect(outcome()).toBe('rolled back');
  });

  it('refuses an empty Organization without opening a transaction', async () => {
    const { client, transaction } = fakeClient();

    expect(() => organizationTransaction(client, '   ', async () => 1)).toThrow(
      'Organization identity is required',
    );
    expect(transaction).not.toHaveBeenCalled();
  });

  it('gives the callback a guarded transaction handle', async () => {
    const { client } = fakeClient();
    const handle = await organizationTransaction(
      client,
      'org_a',
      async (tx) => tx,
    );
    expect(typeof handle.query).toBe('function');
  });
});
