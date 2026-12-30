import { internalError } from '@/common/errors/app-error';
import {
  type PostgresRawParameter,
  type PostgresRawRow,
  type PrismaClient,
  type PrismaTransactionClient,
  type RawRowCodecs,
  createPrismaClient,
  executeRaw,
  isLifecycleProperty,
  isRowlessWrite,
  organizationTransaction,
  queryRawRows,
  runGuardedTransaction,
} from '@/modules/persistence/persistence.module';

import { CONTROL_PLANE_TRANSACTION_OPTIONS } from '@/modules/persistence/public/prisma-transaction-options';

/**
 * What a repository takes: the shared Prisma client, or the runner that wraps
 * it. Test fixtures are Prisma clients too, so a repository has one shape.
 */
export type IdentityRepositoryClient = PrismaClient;

/** Query API a database-lane fixture adds to its Prisma client for assertions. */
export interface PostgresIdentityQueryClient {
  query(
    text: string,
    values: readonly PostgresRawParameter[],
    returnsRow?: RawRowCodecs,
  ): Promise<readonly PostgresRawRow[]>;
  execute?(
    text: string,
    values: readonly PostgresRawParameter[],
  ): Promise<number>;
}

/** The fixture's transaction helper, over the same guarded Prisma transaction. */
export interface PostgresIdentityTransactionalClient
  extends PostgresIdentityQueryClient {
  withTransaction<T>(
    callback: (client: PostgresIdentityQueryClient) => Promise<T>,
  ): Promise<T>;
}

type PrismaRawQueryClient = Pick<PrismaClient, 'raw' | 'query' | 'execute'>;
type PrismaTransactionOptions = Parameters<PrismaClient['transaction']>[1];

class PostgresIdentityTransactionExpiredError extends Error {
  constructor() {
    super('Identity transaction is no longer active');
    this.name = 'PostgresIdentityTransactionExpiredError';
  }
}

/** Executes Identity SQL through Prisma, mapping rows back to `pg` types. */
export async function identityRows<Row extends object = PostgresRawRow>(
  client: PrismaRawQueryClient,
  text: string,
  values: readonly PostgresRawParameter[] = [],
  returnsRow?: RawRowCodecs,
): Promise<readonly Row[]> {
  if (isRowlessWrite(text)) {
    await executeRaw(client, text, [...values]); // arch-check: shared SQL wrapper binds values separately
    return [];
  }

  if (returnsRow === undefined) {
    throw internalError('Identity raw row codecs are required');
  }
  // arch-check: shared SQL wrapper binds values separately
  return queryRawRows<Row>(client, text, values, returnsRow);
}

async function runPrismaTransaction<T>(
  prisma: PrismaClient,
  callback: (transaction: PrismaTransactionClient) => Promise<T>,
): Promise<T> {
  return prisma.transaction(
    async (transaction) =>
      runGuardedTransaction(transaction, callback, {
        expired: () => new PostgresIdentityTransactionExpiredError(),
      }),
    CONTROL_PLANE_TRANSACTION_OPTIONS,
  );
}

export function identityTransaction<T>(
  client: IdentityRepositoryClient,
  callback: (transaction: PrismaTransactionClient) => Promise<T>,
): Promise<T>;
/**
 * Organization-scoped form (#785). The write path passes the Organization
 * explicitly, so the shared transaction seam can declare it to PostgreSQL
 * before any repository statement runs. Repository predicates remain.
 */
export function identityTransaction<T>(
  client: IdentityRepositoryClient,
  organizationId: string,
  callback: (transaction: PrismaTransactionClient) => Promise<T>,
): Promise<T>;
export async function identityTransaction<T>(
  client: IdentityRepositoryClient,
  organizationIdOrCallback:
    | string
    | ((transaction: PrismaTransactionClient) => Promise<T>),
  maybeCallback?: (transaction: PrismaTransactionClient) => Promise<T>,
): Promise<T> {
  if (typeof organizationIdOrCallback === 'function') {
    return runPrismaTransaction(client, organizationIdOrCallback);
  }
  if (maybeCallback === undefined) {
    throw internalError('Identity transaction callback is required');
  }
  return organizationTransaction(
    client,
    organizationIdOrCallback,
    maybeCallback,
  );
}

/**
 * Wraps the shared Prisma client with Identity's ADR-0083 transaction guard.
 * The callback receives Prisma's transaction client directly.
 */
export function createIdentityTransactionRunner(
  prisma: PrismaClient,
): PrismaClient {
  return new Proxy({} as PrismaClient, {
    get(_target, property) {
      if (property === 'close') {
        return Reflect.get(_target, property);
      }
      if (isLifecycleProperty(property)) {
        return undefined;
      }
      if (property === 'constructor') {
        return Object;
      }
      if (property === 'transaction') {
        return async <Result>(
          callback: (transaction: PrismaTransactionClient) => Promise<Result>,
          _options?: PrismaTransactionOptions,
        ) => runPrismaTransaction(prisma, callback);
      }
      const value = prisma[property as keyof PrismaClient];
      if (typeof value !== 'function') {
        return value;
      }
      return value.bind(prisma);
    },
  });
}

/**
 * A deployment without a control-plane URL still has to assemble the module
 * graph, so the test fixture resolves without a pool and fails on first use.
 */
function missingDatabaseUrl(): never {
  throw internalError('DATABASE_URL is missing');
}

/** A Prisma client with the query helpers a database-lane spec asserts through. */
export type IdentityFixtureClient = PrismaClient &
  PostgresIdentityTransactionalClient & {
    close(): Promise<void>;
  };

function testIdentityClient(
  prisma: PrismaClient,
  close: () => Promise<void>,
): IdentityFixtureClient {
  const runtimeClient = createIdentityTransactionRunner(prisma);
  return new Proxy(runtimeClient as IdentityFixtureClient, {
    get(target, property, receiver) {
      if (property === 'query') {
        return (
          statement: string | Parameters<PrismaClient['query']>[0],
          values: readonly PostgresRawParameter[] = [],
          returnsRow?: RawRowCodecs,
        ):
          | Promise<readonly PostgresRawRow[]>
          | ReturnType<PrismaClient['query']> => {
          if (typeof statement === 'string')
            return identityRows(runtimeClient, statement, values, returnsRow);
          return runtimeClient.query(statement);
        };
      }
      if (property === 'execute') {
        return async (
          statement: string | Parameters<PrismaClient['execute']>[0],
          values: readonly PostgresRawParameter[] = [],
        ) => {
          if (typeof statement === 'string')
            return executeRaw(runtimeClient, statement, values);
          return runtimeClient.execute(statement);
        };
      }
      if (property === 'withTransaction') {
        return async <T>(
          callback: (transaction: PostgresIdentityQueryClient) => Promise<T>,
        ) =>
          runtimeClient.transaction(async (transaction) =>
            callback({
              query: async (text, values, returnsRow) =>
                identityRows(transaction, text, values, returnsRow),
              execute: async (text, values) =>
                executeRaw(transaction, text, values),
            }),
          );
      }
      if (property === 'close') {
        return close;
      }
      const value = target[property as keyof IdentityFixtureClient];
      return typeof value === 'function' ? value.bind(receiver) : value;
    },
  });
}

/** Test-only factory for database-lane specs; no production module may use it. */
export function createPostgresIdentityClient(
  databaseUrl: string,
): IdentityFixtureClient {
  if (databaseUrl.trim().length === 0) {
    const missingPrisma = new Proxy({} as PrismaClient, {
      get: () => missingDatabaseUrl(),
    });
    return testIdentityClient(missingPrisma, async () => undefined);
  }

  const holder = createPrismaClient('integration-test', databaseUrl);
  return testIdentityClient(holder.prisma, async () => holder.close());
}
