import { internalError } from '@/common/errors/app-error';
import { isRecord } from '@/common/is-record';
import {
  isRowlessWrite,
  normalizeRawRows,
  postgresError,
  runGuardedTransaction,
} from '@/modules/persistence/persistence.module';
import { CONTROL_PLANE_TRANSACTION_OPTIONS } from '@/modules/persistence/public/prisma-transaction-options';
import type { Prisma, PrismaClient } from '@prisma-client/client';

export type AuthRepositoryClient = PrismaClient;
export type AuthSqlClient = Prisma.TransactionClient | PrismaClient;
export type AuthTransactionClient = Prisma.TransactionClient;

/**
 * Raw row types stay explicit at Prisma's untyped SQL boundary. The promise is
 * observed at once so a statement the caller never awaits cannot become an
 * unhandled rejection; the transaction guard still sees its failure.
 */
// Stays non-async: the returned promise already carries a catch, so an
// unawaited statement cannot become an unhandled rejection; an async wrapper
// would add an uncaught rejection for that same caller.
// oxlint-disable-next-line typescript/promise-function-async
export function authQueryRows<T extends object = Record<string, unknown>>(
  client: AuthSqlClient,
  text: string,
  values: readonly unknown[],
): Promise<readonly T[]> {
  const query = isRowlessWrite(text)
    ? client // arch-check: shared SQL wrapper binds values separately
        .$executeRawUnsafe(text, ...values)
        .then(() => [] as readonly T[])
    : client // arch-check: shared SQL wrapper binds values separately
        .$queryRawUnsafe<readonly T[]>(text, ...values)
        .then(normalizeRawRows);
  const translated = query.catch((error) => {
    throw postgresError(error);
  });
  void translated.catch(() => undefined);
  return translated;
}

export async function authDatabaseNow(client: AuthSqlClient): Promise<Date> {
  const rows = await authQueryRows<{ now: Date }>(
    client,
    'SELECT clock_timestamp() AS now',
    [],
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
    readonly maxWait: number;
    readonly timeout: number;
  } = CONTROL_PLANE_TRANSACTION_OPTIONS,
): Promise<T> {
  // A model operation that violates a constraint is reported by Prisma's code;
  // callers branch on the SQLSTATE a raw statement would have thrown.
  return client
    .$transaction(
      async (transaction) =>
        runGuardedTransaction(transaction, callback, {
          expired: () => internalError('Auth transaction is no longer active'),
          mapFailure: postgresError,
        }),
      options,
    )
    .catch((error) => {
      throw postgresError(error);
    });
}
