import {
  AUTH_DATABASE_NOW_OVERRIDE,
  authQueryRows,
  authTransaction,
} from '@/modules/auth/shared/infrastructure/persistence/auth-prisma';
import {
  type PostgresRawParameter,
  type PostgresRawRow,
  type PrismaClient,
  type PrismaTransactionClient,
  createPrismaClient,
} from '@/modules/persistence/persistence.module';

/** Query API a database-lane fixture adds to its Prisma client for assertions. */
export interface PostgresAuthQueryClient {
  query(
    text: string,
    values: readonly PostgresRawParameter[],
  ): Promise<readonly PostgresRawRow[]>;
}

/**
 * A Prisma client with the helpers database-lane specs assert through. It is
 * the same client a repository takes, so a fixture cannot pass on behavior the
 * runtime does not have.
 */
export type PostgresAuthClient = PrismaClient &
  PostgresAuthQueryClient & {
    checkConnection(timeoutMs: number): Promise<void>;
    /** The callback's handle is the guarded Prisma transaction, plus `query`. */
    transaction<T>(
      callback: (
        client: PrismaTransactionClient & PostgresAuthQueryClient,
      ) => Promise<T>,
    ): Promise<T>;
    close(): Promise<void>;
  };

type PrismaQueryPlan = Parameters<PrismaClient['query']>[0];
type PrismaQueryResult = ReturnType<PrismaClient['query']>;
type PostgresAuthQuery = {
  (
    text: string,
    values: readonly PostgresRawParameter[],
  ): Promise<readonly PostgresRawRow[]>;
  (plan: PrismaQueryPlan): PrismaQueryResult;
};

function queryFor(target: PrismaClient | PrismaTransactionClient) {
  return ((
    input: string | PrismaQueryPlan,
    values: readonly PostgresRawParameter[],
  ): Promise<readonly PostgresRawRow[]> | PrismaQueryResult => {
    if (typeof input === 'string') return authQueryRows(target, input, values);
    return target.query(input);
  }) as PostgresAuthQuery;
}

function withQuery(
  transaction: PrismaTransactionClient,
): PrismaTransactionClient & PostgresAuthQueryClient {
  return new Proxy(transaction, {
    get(target, property) {
      if (property === 'query') return queryFor(target);
      const value = target[property as keyof PrismaTransactionClient];
      return typeof value === 'function' ? value.bind(target) : value;
    },
  }) as PrismaTransactionClient & PostgresAuthQueryClient;
}

function fixtureClient(
  prisma: PrismaClient,
  checkConnection: (timeoutMs: number) => Promise<void>,
  close: () => Promise<void>,
): PostgresAuthClient {
  const helpers = {
    query: async (text: string, values: readonly PostgresRawParameter[]) =>
      authQueryRows(prisma, text, values),
    transaction: async <T>(
      callback: (
        client: PrismaTransactionClient & PostgresAuthQueryClient,
      ) => Promise<T>,
    ) =>
      authTransaction(prisma, async (transaction) =>
        callback(withQuery(transaction)),
      ),
    checkConnection,
    close,
  };

  return new Proxy(prisma, {
    get(target, property) {
      if (property in helpers) {
        if (property === 'query') return queryFor(target);
        return helpers[property as keyof typeof helpers];
      }
      const value = target[property as keyof PrismaClient];
      return typeof value === 'function' ? value.bind(target) : value;
    },
  }) as PostgresAuthClient;
}

/** Test-only factory for database-lane fixtures; production injects Prisma. */
export function createPostgresAuthClient(
  databaseUrl: string,
): PostgresAuthClient {
  if (databaseUrl.trim().length === 0) {
    const missingDatabaseUrl = (): never => {
      throw new Error('DATABASE_URL is missing');
    };
    return fixtureClient(
      new Proxy({} as PrismaClient, { get: () => missingDatabaseUrl() }),
      async () => missingDatabaseUrl(),
      async () => undefined,
    );
  }

  const holder = createPrismaClient('integration-test', databaseUrl);

  return fixtureClient(
    holder.prisma,
    async (timeoutMs) => holder.checkConnection(timeoutMs),
    async () => holder.close(),
  );
}

/** Real PostgreSQL client and transactions with a controlled admission clock. */
export function withAuthDatabaseClock(
  client: PostgresAuthClient,
  readNow: () => Date,
): PostgresAuthClient {
  const wrap = <T extends object>(target: T): T =>
    new Proxy(target, {
      get(owner, property) {
        const value = Reflect.get(owner, property, owner);
        if (property === AUTH_DATABASE_NOW_OVERRIDE) return readNow;
        if (property === 'transaction' && typeof value === 'function') {
          const transaction = value.bind(owner) as PrismaClient['transaction'];
          return async <TResult>(
            callback: (
              transaction: PrismaTransactionClient,
            ) => Promise<TResult>,
            options?: Parameters<PrismaClient['transaction']>[1],
          ): Promise<TResult> =>
            transaction(
              async (transaction) => callback(wrap(transaction)),
              options,
            );
        }
        if (typeof value !== 'function') return value;
        const method = owner[property as keyof T];
        return typeof method === 'function'
          ? (method.bind(owner) as T[keyof T])
          : method;
      },
    });

  return wrap(client);
}
