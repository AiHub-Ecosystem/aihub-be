import {
  type PrismaTransactionClient,
  queryRawRows,
} from '@/modules/persistence/persistence.module';
import type { Pool } from 'pg';

// oxlint-disable typescript/promise-function-async -- transaction wrappers
// return transaction's promise unchanged; ordering specs race its commit.

import {
  type StatementProbe,
  interceptStatements,
} from '@/modules/persistence/testing/query-fake-client';
import { waitForBlockedBy } from '../shared/database';
import type { PostgresAuthClient } from './postgres-auth.client';

function forwardClientProperty(
  target: PostgresAuthClient,
  property: keyof PostgresAuthClient,
): PostgresAuthClient[keyof PostgresAuthClient] {
  const value = target[property];
  return typeof value === 'function' ? value.bind(target) : value;
}

/**
 * The real client with `transaction` held open after its callback, so a
 * spec decides when the lock the repository took is released.
 */

export function pauseBeforeCommit(client: PostgresAuthClient): {
  readonly client: PostgresAuthClient;
  readonly locked: Promise<number>;
  readonly release: () => void;
} {
  let release = () => {};
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  let report = (_pid: number) => {};
  const locked = new Promise<number>((resolve) => {
    report = resolve;
  });
  return {
    locked,
    release,
    // Holds the transaction open after its callback: the real client, with
    // `transaction` replaced, so whatever statements the repository issues
    // inside it are the engine's and the lock outlives the callback.
    client: new Proxy(client, {
      get(target, property) {
        if (property !== 'transaction')
          return forwardClientProperty(
            target,
            property as keyof PostgresAuthClient,
          );
        return <T>(
          callback: (transaction: PrismaTransactionClient) => Promise<T>,
        ) =>
          target.transaction(async (transaction) => {
            const result = await callback(transaction);
            const rows = await queryRawRows<{ pid: number }>(
              transaction,
              'SELECT pg_backend_pid() AS pid',
              [],
              { pid: 'pg/int4@1' },
            );
            const pid = rows[0]?.pid;
            if (typeof pid !== 'number')
              throw new Error('transaction reported no backend pid');
            report(pid);
            await released;
            return result;
          });
      },
    }),
  };
}

/**
 * Runs `first` on a client that holds its transaction open, starts `second`
 * once `first` holds its locks, and releases `first` only after `second` is
 * queued behind it. Both outcomes come back, so a spec asserts the ordering.
 */
export async function racePausedFirst<First, Second>(
  pool: Pool,
  client: PostgresAuthClient,
  first: (pausedClient: PostgresAuthClient) => Promise<First>,
  second: () => Promise<Second>,
): Promise<readonly [First, Second]> {
  const paused = pauseBeforeCommit(client);
  const firstResult = first(paused.client);
  let secondResult: Promise<Second> | undefined;
  try {
    const pid = await Promise.race([
      paused.locked,
      firstResult.then(() => {
        throw new Error('transaction finished before the commit barrier');
      }),
    ]);
    secondResult = second();
    await waitForBlockedBy(pool, pid);
    paused.release();
    return await Promise.all([firstResult, secondResult]);
  } finally {
    paused.release();
    await Promise.allSettled([firstResult, secondResult]);
  }
}

/**
 * The real client whose transactions stop at the first statement `stopAt`
 * accepts, after the statements before it have taken their locks. `pid` is the
 * backend of the stopped transaction, for `waitForBlockedBy`.
 */
export function pauseAtStatement(
  client: PostgresAuthClient,
  stopAt: (statement: StatementProbe) => boolean,
): {
  readonly client: PostgresAuthClient;
  readonly reached: Promise<void>;
  readonly pid: () => number;
  readonly resume: () => void;
} {
  let resume = () => {};
  const resumed = new Promise<void>((resolve) => {
    resume = resolve;
  });
  let reach = () => {};
  const reached = new Promise<void>((resolve) => {
    reach = resolve;
  });
  let backendPid = 0;
  return {
    reached,
    resume,
    pid: () => backendPid,
    client: new Proxy(client, {
      get(target, property) {
        if (property !== 'transaction')
          return forwardClientProperty(
            target,
            property as keyof PostgresAuthClient,
          );
        return <T>(
          callback: (transaction: PrismaTransactionClient) => Promise<T>,
        ) =>
          target.transaction(async (transaction) => {
            const rows = await queryRawRows<{ pid: number }>(
              transaction,
              'SELECT pg_backend_pid() AS pid',
              [],
              { pid: 'pg/int4@1' },
            );
            backendPid = rows[0]?.pid ?? 0;
            return callback(
              interceptStatements(transaction, async (statement) => {
                if (stopAt(statement)) {
                  reach();
                  await resumed;
                }
              }),
            );
          });
      },
    }),
  };
}
