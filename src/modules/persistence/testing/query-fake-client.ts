import { isRecord } from '@/common/is-record';
import type { PrismaClient } from '@prisma-client/client';

/** The one statement entry point a query-shaped fake or wrapper implements. */
export interface QueryHandle {
  query(text: string, values: readonly unknown[]): Promise<readonly unknown[]>;
}

/** A fake that answers statements, and opens transactions when it can. */
export interface QueryFake extends QueryHandle {
  transaction?<T>(
    callback: (handle: QueryHandle) => Promise<T>,
    options?: unknown,
  ): Promise<T>;
}

/**
 * What a `$executeRawUnsafe` write answers on these two bridges when the
 * caller did not script a count. Real Prisma returns the affected-row count;
 * a fake has no engine to count with, so it answers `1` — one row affected,
 * as if the single statement it stands in for hit. Keep this the only place
 * the default is named: the two bridges must not drift apart again (#1135).
 */
export const DEFAULT_EXECUTE_RAW_COUNT = 1;

function rawMethods(handle: QueryHandle) {
  return {
    $queryRawUnsafe: async (text: string, ...values: unknown[]) =>
      handle.query(text, values),
    $executeRawUnsafe: async (text: string, ...values: unknown[]) => {
      await handle.query(text, values);
      return DEFAULT_EXECUTE_RAW_COUNT;
    },
  };
}

/**
 * A Prisma-shaped client whose statements go to a fake that matches on SQL
 * text. It exists for specs that script statements or inject failures by their
 * text; a repository takes Prisma, so the fake is adapted rather than injected.
 *
 * Only raw statements and `$transaction` exist on it. A repository that reads
 * through a model delegate needs a fake of its own.
 *
 * `$executeRawUnsafe` answers `DEFAULT_EXECUTE_RAW_COUNT`; callers that need
 * an exact row count must run against the database lane, not a fake. A
 * `$transaction` callback's `options` (`maxWait`, `timeout`, `isolationLevel`)
 * are handed to the fake as they are — the fake records them, it does not
 * enforce them — so a spec can assert a repository asked for a particular
 * isolation level even though the fake cannot simulate one.
 */
export function prismaFromQueryFake(fake: QueryFake): PrismaClient {
  return {
    ...rawMethods(fake),
    $transaction: async (
      callback: (transaction: unknown) => Promise<unknown>,
      options?: unknown,
    ) => {
      if (fake.transaction === undefined) {
        throw new Error('This query fake does not open transactions');
      }
      return fake.transaction(
        (handle) => callback(rawMethods(handle)),
        options,
      );
    },
  } as unknown as PrismaClient;
}

export type StatementProbe =
  | {
      readonly kind: 'raw';
      readonly text: string;
      readonly values: readonly unknown[];
    }
  | {
      readonly kind: 'model';
      readonly model: string;
      readonly action: string;
      readonly args: readonly unknown[];
    };

/**
 * The real client with a hook in front of every statement, raw or through a
 * model delegate, inside a transaction or outside it. A hook that throws fails
 * that statement before it reaches the database, which is how a spec makes one
 * write of a unit of work fail and checks the rest rolled back.
 */
export function interceptStatements(
  prisma: PrismaClient,
  before: (statement: StatementProbe) => void | Promise<void>,
): PrismaClient {
  const wrap = <T extends object>(target: T): T =>
    new Proxy(target, {
      get(owner, property) {
        const value = Reflect.get(owner, property, owner) as unknown;

        if (
          (property === '$queryRawUnsafe' ||
            property === '$executeRawUnsafe') &&
          typeof value === 'function'
        ) {
          return async (text: string, ...values: unknown[]) => {
            await before({ kind: 'raw', text, values });
            const result: unknown = Reflect.apply(value, owner, [
              text,
              ...values,
            ]);
            return result;
          };
        }

        if (property === '$transaction' && typeof value === 'function') {
          return (callback: unknown, options?: unknown) => {
            let result: unknown;
            if (typeof callback === 'function') {
              result = Reflect.apply(value, owner, [
                (transaction: object) =>
                  (callback as (tx: object) => unknown)(wrap(transaction)),
                options,
              ]);
            } else {
              result = Reflect.apply(value, owner, [callback, options]);
            }
            return result;
          };
        }

        if (
          typeof property === 'string' &&
          !property.startsWith('$') &&
          isRecord(value)
        ) {
          return new Proxy(value, {
            get(delegate, action) {
              const method = Reflect.get(delegate, action, delegate) as unknown;
              if (typeof method !== 'function' || typeof action !== 'string') {
                return method;
              }
              return async (...args: unknown[]) => {
                await before({ kind: 'model', model: property, action, args });
                const result: unknown = Reflect.apply(method, delegate, args);
                return result;
              };
            },
          });
        }

        if (typeof value !== 'function') {
          return value;
        }
        const bound: unknown = value.bind(owner);
        return bound;
      },
    });

  return wrap(prisma);
}

export interface ScriptedStatement {
  /** The SQL text of a raw statement, or `model.action` of a delegate call. */
  readonly name: string;
  /** The raw values, or the single argument object of a delegate call. */
  readonly args: readonly unknown[];
  /** `0` outside any transaction, then one number per transaction opened. */
  readonly transaction: number;
}

const DEFAULT_ANSWERS: Readonly<Record<string, unknown>> = {
  updateMany: { count: 1 },
  deleteMany: { count: 1 },
  createMany: { count: 1 },
  findFirst: null,
  findUnique: null,
  findMany: [],
  count: 0,
};

/**
 * A Prisma-shaped client that answers statements from a script and records each
 * one with the transaction that issued it, so a spec can check what a unit of
 * work wrote and that it rode one transaction, without a database.
 *
 * Statements are answered in the order they are issued: \`outside\` for those
 * on the client itself, \`inside\` for those in the next transaction. An
 * \`undefined\` entry, or running out of script, answers with the action's
 * default (a count of one for a write, nothing for a read).
 */
export class ScriptedPrisma {
  readonly statements: ScriptedStatement[] = [];
  outside: unknown[] = [];
  inside: unknown[] = [];
  failure: unknown;
  /** How many transactions this client was asked to open. */
  opened = 0;
  /** The options of each `$transaction` call in issue order. */
  readonly transactionOptions: unknown[] = [];

  private answer(queue: unknown[], position: number, action: string): unknown {
    const scripted = queue[position];
    if (scripted !== undefined) {
      return scripted;
    }
    if (action === '$queryRawUnsafe') return [];
    if (action === '$executeRawUnsafe') return DEFAULT_EXECUTE_RAW_COUNT;
    return action in DEFAULT_ANSWERS ? DEFAULT_ANSWERS[action] : {};
  }

  private surface(queue: () => unknown[], transaction: () => number) {
    let position = 0;
    const record = (name: string, args: readonly unknown[], action: string) => {
      this.statements.push({ name, args, transaction: transaction() });
      return this.answer(queue(), position++, action);
    };

    return new Proxy(
      {},
      {
        get: (_target, property) => {
          if (typeof property !== 'string') return undefined;
          if (
            property === '$queryRawUnsafe' ||
            property === '$executeRawUnsafe'
          ) {
            return async (text: string, ...values: unknown[]) => {
              if (
                property === '$queryRawUnsafe' &&
                text === 'SELECT clock_timestamp() AS now'
              ) {
                this.statements.push({
                  name: text,
                  args: values,
                  transaction: transaction(),
                });
                return [{ now: new Date('2026-09-19T00:00:00.000Z') }];
              }
              return record(text, values, property);
            };
          }
          if (property.startsWith('$') || property === 'then') return undefined;
          return new Proxy(
            {},
            {
              get: (_delegate, action) =>
                typeof action === 'string'
                  ? async (argument: unknown) =>
                      record(`${property}.${action}`, [argument], action)
                  : undefined,
            },
          );
        },
      },
    );
  }

  client(): PrismaClient {
    const outside = this.surface(
      () => this.outside,
      () => 0,
    ) as Record<string, unknown>;

    return new Proxy(outside, {
      get: (target, property) => {
        if (property === '$transaction') {
          return async (
            callback: (tx: unknown) => Promise<unknown>,
            options?: unknown,
          ) => {
            if (this.failure !== undefined) {
              throw this.failure;
            }
            this.transactionOptions.push(options);
            const transaction = ++this.opened;
            const queue = this.inside;
            this.inside = [];
            return callback(
              this.surface(
                () => queue,
                () => transaction,
              ),
            );
          };
        }
        const value: unknown = Reflect.get(target, property);
        return value;
      },
    }) as unknown as PrismaClient;
  }
}
