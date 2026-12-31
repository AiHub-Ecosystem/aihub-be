import { internalError } from '@/common/errors/app-error';
import { isRecord } from '@/common/is-record';
import {
  type JavaScriptValue,
  type PostgresRawParameter,
  type PostgresRawRow,
  type PrismaClient,
  type PrismaTransactionClient,
  type RawRowCodecs,
  executeRaw,
  isRowlessWrite,
  postgresError,
  queryRawRows,
  runGuardedTransaction,
} from '@/modules/persistence/persistence.module';
import { CONTROL_PLANE_TRANSACTION_OPTIONS } from '@/modules/persistence/public/prisma-transaction-options';

export type AuthRepositoryClient = PrismaClient;
export const AUTH_DATABASE_NOW_OVERRIDE = Symbol('auth-database-now-override');
export type AuthSqlClient = (PrismaTransactionClient | PrismaClient) & {
  readonly [AUTH_DATABASE_NOW_OVERRIDE]?: () => Date;
};
export type AuthTransactionClient = PrismaTransactionClient;

/**
 * Raw row types stay explicit at Prisma's untyped SQL boundary. The promise is
 * observed at once so a statement the caller never awaits cannot become an
 * unhandled rejection; the transaction guard still sees its failure.
 */
// Stays non-async: the returned promise already carries a catch, so an
// unawaited statement cannot become an unhandled rejection; an async wrapper
// would add an uncaught rejection for that same caller.
// oxlint-disable-next-line typescript/promise-function-async
export function authQueryRows<T extends object = PostgresRawRow>(
  client: AuthSqlClient,
  text: string,
  values: readonly PostgresRawParameter[],
  returnsRow?: RawRowCodecs,
): Promise<readonly T[]> {
  const query = isRowlessWrite(text)
    ? executeRaw(client, text, values).then(() => [] as readonly T[])
    : returnsRow === undefined
      ? Promise.reject(internalError('Auth raw row codecs are required'))
      : queryRawRows<T>(client, text, values, returnsRow);
  const translated = query.catch(async (error) =>
    Promise.reject(postgresError(error as JavaScriptValue)),
  );
  void translated.catch(() => undefined);
  return translated;
}

export async function authDatabaseNow(client: AuthSqlClient): Promise<Date> {
  const readOverride = client[AUTH_DATABASE_NOW_OVERRIDE];
  if (readOverride !== undefined) {
    const now = readOverride();
    if (!(now instanceof Date) || Number.isNaN(now.getTime())) {
      throw internalError('Auth database clock is unavailable');
    }
    return now;
  }
  const rows = await authQueryRows<{ now: Date }>(
    client,
    'SELECT clock_timestamp() AS now',
    [],
    { now: 'pg/timestamptz-date@1' },
  );
  const now = rows[0]?.now;
  if (!(now instanceof Date) || Number.isNaN(now.getTime())) {
    throw internalError('Auth database clock is unavailable');
  }
  return now;
}

/**
 * A duplicate key from either path: the SQLSTATE a raw statement reports, or
 * the code Prisma gives a model operation for the same violation.
 */
export function isUniqueViolation(error: unknown): boolean {
  if (!isRecord(error) || !('code' in error)) {
    return false;
  }
  const code = error['code'];
  return code === '23505' || code === 'P2002';
}

export async function authTransaction<T>(
  client: AuthRepositoryClient,
  callback: (transaction: AuthTransactionClient) => Promise<T>,
  options: {
    readonly timeout: number;
  } = CONTROL_PLANE_TRANSACTION_OPTIONS,
): Promise<T> {
  // A model operation that violates a constraint is reported by Prisma's code;
  // callers branch on the SQLSTATE a raw statement would have thrown.
  return client
    .transaction(
      async (transaction) =>
        runGuardedTransaction(transaction, callback, {
          expired: () => internalError('Auth transaction is no longer active'),
          mapFailure: postgresError,
        }),
      options,
    )
    .catch(async (error) =>
      Promise.reject(postgresError(error as JavaScriptValue)),
    );
}
