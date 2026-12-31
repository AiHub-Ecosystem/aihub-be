import type {
  PostgresRawParameter,
  PostgresRawRow,
  PrismaClient,
} from '@/modules/persistence/persistence.module';
import {
  type QueryFake,
  type QueryHandle,
  prismaFromQueryFake,
} from '@/modules/persistence/testing/query-fake-client';

export function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

type QueryHandler = (
  sql: string,
  ...values: PostgresRawParameter[]
) => Promise<readonly PostgresRawRow[]>;
type ExecuteHandler = (
  sql: string,
  ...values: PostgresRawParameter[]
) => Promise<number>;

/** A fake Prisma client whose transaction records commit or rollback. */
export function fakePrismaClient(
  query: QueryHandler,
  execute: ExecuteHandler = async () => 0,
) {
  const queryRaw = jest.fn(query);
  const executeRaw = jest.fn(execute);
  let outcome: 'committed' | 'rolled back' | undefined;
  const handle: QueryHandle = {
    query: async (sql, values) => queryRaw(sql, ...values),
    execute: async (sql, values) => executeRaw(sql, ...values),
  };
  const transaction = jest.fn(
    async <T>(
      callback: (client: QueryHandle) => Promise<T>,
      _options?: Parameters<PrismaClient['transaction']>[1],
    ): Promise<T> => {
      try {
        const result = await callback(handle);
        outcome = 'committed';
        return result;
      } catch (error) {
        outcome = 'rolled back';
        throw error;
      }
    },
  ) as jest.MockedFunction<NonNullable<QueryFake['transaction']>>;
  const fake: QueryFake = {
    query: async (sql, values) => queryRaw(sql, ...values),
    execute: async (sql, values) => executeRaw(sql, ...values),
    transaction,
  };

  return {
    client: prismaFromQueryFake(fake),
    queryRaw,
    executeRaw,
    transaction,
    outcome: () => outcome,
  };
}
