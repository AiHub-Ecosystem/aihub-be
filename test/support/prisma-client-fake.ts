import { Prisma, type PrismaClient } from '@prisma-client/client';

export function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

/**
 * A fake Prisma client whose `$transaction` runs the callback over the raw
 * query mocks and records whether it committed or rolled back (register
 * N17). Callers wrap `client` with their own transaction runner as needed.
 */
export function fakePrismaClient(
  query: (...args: unknown[]) => Promise<readonly Record<string, unknown>[]>,
  execute: (...args: unknown[]) => Promise<number> = async () => 0,
) {
  const queryRaw = jest.fn(query);
  const executeRaw = jest.fn(execute);
  let outcome: 'committed' | 'rolled back' | undefined;
  const transaction = jest.fn(
    async (
      callback: (client: Prisma.TransactionClient) => Promise<unknown>,
      _options?: { readonly maxWait?: number; readonly timeout?: number },
    ) => {
      try {
        const result = await callback({
          $queryRawUnsafe: queryRaw,
          $executeRawUnsafe: executeRaw,
        } as unknown as Prisma.TransactionClient);
        outcome = 'committed';
        return result;
      } catch (error) {
        outcome = 'rolled back';
        throw error;
      }
    },
  );
  const client = {
    $queryRawUnsafe: queryRaw,
    $executeRawUnsafe: executeRaw,
    $transaction: transaction,
  } as unknown as PrismaClient;

  return {
    client,
    queryRaw,
    executeRaw,
    transaction,
    outcome: () => outcome,
  };
}
