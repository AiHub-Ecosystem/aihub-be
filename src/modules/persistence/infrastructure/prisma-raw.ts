import { Buffer } from 'node:buffer';
import { internalError } from '@/common/errors/app-error';
import { isRecord } from '@/common/is-record';
import { BigNumber, param } from '@prisma/orm-postgres/runtime';

import type { PrismaClient, PrismaTransactionClient } from './prisma-runtime';

export { param };

type RawSqlClient = Pick<PrismaClient, 'raw'>;
type RawQueryClient = RawSqlClient & Pick<PrismaClient, 'query'>;
type RawExecuteClient = RawSqlClient & Pick<PrismaClient, 'execute'>;
type RawSqlInterpolation = Parameters<PrismaClient['raw']['sql']>[1];
export type RawRowCodecs = Parameters<
  ReturnType<PrismaClient['raw']['sql']>['returnsRow']
>[0];

export type PostgresJsonValue =
  | string
  | number
  | boolean
  | null
  | readonly PostgresJsonValue[]
  | { readonly [key: string]: PostgresJsonValue };
export type PostgresRawValue =
  | PostgresJsonValue
  | bigint
  | Date
  | Buffer
  | Uint8Array
  | BigNumber;
export type PostgresRawParameter =
  | PostgresRawValue
  | readonly PostgresRawValue[]
  | ReturnType<typeof param>;
export type PostgresRawRow = Readonly<Record<string, PostgresRawValue>>;
export type JavaScriptValue =
  | object
  | string
  | number
  | bigint
  | boolean
  | symbol
  | null
  | undefined;

function isPostgresRawValueArray(
  value: PostgresRawParameter,
): value is readonly PostgresRawValue[] {
  return Array.isArray(value);
}

function textArrayLiteral(
  values: readonly (string | number | bigint | boolean | Date | null)[],
): string {
  return `{${values
    .map((value) =>
      value === null
        ? 'NULL'
        : `"${(value instanceof Date ? value.toISOString() : String(value)).replace(/[\\"]/g, (character) => `\\${character}`)}"`,
    )
    .join(',')}}`;
}

/**
 * Prisma 8 accepts SQL only as a tagged template. This parser turns the
 * repository's static `$1` SQL into that parameterized form without treating
 * placeholders inside literals or comments as bindings.
 */
function positionalTemplate(
  text: string,
  values: readonly PostgresRawParameter[],
): {
  readonly strings: TemplateStringsArray;
  readonly values: readonly RawSqlInterpolation[];
} {
  const chunks: string[] = [];
  const bound: RawSqlInterpolation[] = [];
  const used = new Set<number>();
  let literalStart = 0;
  let blockDepth = 0;
  let quote: "'" | '"' | undefined;
  let dollarQuote: string | undefined;

  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    const next = text[index + 1];
    if (dollarQuote !== undefined) {
      if (text.startsWith(dollarQuote, index)) {
        index += dollarQuote.length - 1;
        dollarQuote = undefined;
      }
      continue;
    }
    if (quote !== undefined) {
      if (char === quote && next === quote) {
        index += 1;
      } else if (char === quote) {
        quote = undefined;
      } else if (char === '\\' && quote === "'" && next !== undefined) {
        index += 1;
      }
      continue;
    }
    if (blockDepth > 0) {
      if (char === '/' && next === '*') {
        blockDepth += 1;
        index += 1;
      } else if (char === '*' && next === '/') {
        blockDepth -= 1;
        index += 1;
      }
      continue;
    }
    if (char === '-' && next === '-') {
      const lineEnd = text.indexOf('\n', index + 2);
      index = lineEnd === -1 ? text.length : lineEnd;
      continue;
    }
    if (char === '/' && next === '*') {
      blockDepth = 1;
      index += 1;
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      continue;
    }
    if (char === '$') {
      const delimiter = /^\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$/.exec(
        text.slice(index),
      );
      if (delimiter !== null) {
        dollarQuote = delimiter[0];
        index += dollarQuote.length - 1;
        continue;
      }
      const placeholder = /^\$(\d+)/.exec(text.slice(index));
      if (placeholder !== null) {
        const slot = Number(placeholder[1]);
        if (!Number.isSafeInteger(slot) || slot < 1 || slot > values.length) {
          throw internalError(
            `SQL placeholder $${placeholder[1]} has no bound value`,
          );
        }
        chunks.push(text.slice(literalStart, index));
        const value = values[slot - 1];
        if (value === undefined) {
          throw internalError(
            `SQL placeholder $${placeholder[1]} has no bound value`,
          );
        }
        bound.push(rawInterpolation(value));
        used.add(slot);
        index += placeholder[0].length - 1;
        literalStart = index + 1;
      }
    }
  }
  if (quote !== undefined || blockDepth !== 0 || dollarQuote !== undefined) {
    throw internalError('SQL contains an unterminated literal or comment');
  }
  chunks.push(text.slice(literalStart));
  if (used.size !== values.length) {
    throw internalError('SQL positional values must all be referenced');
  }
  const strings = Object.assign(chunks, {
    raw: chunks,
  }) as TemplateStringsArray;
  return { strings, values: bound };
}

function rawInterpolation(value: PostgresRawParameter): RawSqlInterpolation {
  if (value instanceof Date)
    return param(value, { codecId: 'pg/timestamptz-date@1' });
  if (isPostgresRawValueArray(value)) {
    return param(
      textArrayLiteral(
        value.map((item) =>
          item instanceof Date ||
          typeof item === 'string' ||
          typeof item === 'number' ||
          typeof item === 'bigint' ||
          typeof item === 'boolean' ||
          item === null
            ? item
            : JSON.stringify(item),
        ) as readonly (string | number | bigint | boolean | Date | null)[],
      ),
      { codecId: 'pg/text@1' },
    );
  }
  if (value === null) return param(null, { codecId: 'pg/text@1' });
  if (value instanceof Uint8Array) return value;
  if (BigNumber.isBigNumber(value))
    return param(value.toString(), { codecId: 'pg/numeric@1' });
  if (typeof value === 'object') {
    const reference = value as { readonly kind?: string };
    return reference.kind === 'param-ref'
      ? (value as RawSqlInterpolation)
      : param(JSON.stringify(value), { codecId: 'pg/jsonb@1' });
  }
  return value;
}

function rawStatement(
  client: RawSqlClient,
  text: string,
  values: readonly PostgresRawParameter[],
) {
  const template = positionalTemplate(text, values);
  return client.raw.sql(template.strings, ...template.values);
}

export async function queryRawRows<T extends object = PostgresRawRow>(
  client: RawQueryClient,
  text: string,
  values: readonly PostgresRawParameter[],
  returnsRow: RawRowCodecs,
): Promise<readonly T[]> {
  const rows = await client.query(
    rawStatement(client, text, values).returnsRow(returnsRow).build(),
  );
  return normalizeRawRows(rows) as readonly T[];
}

export async function executeRaw(
  client: RawExecuteClient,
  text: string,
  values: readonly PostgresRawParameter[] = [],
): Promise<number> {
  const result = await client.execute(
    rawStatement(client, text, values).affectedCount().build(),
  );
  return result.affectedRows;
}

/**
 * Raw-SQL and transaction plumbing shared by persistence adapters. Modules
 * keep their own row mapping; what lives here would otherwise be copied.
 */

const LIFECYCLE_PROPERTIES: ReadonlySet<PropertyKey> = new Set([
  'then',
  'onModuleInit',
  'onModuleDestroy',
  'onApplicationBootstrap',
  'onApplicationShutdown',
  'beforeApplicationShutdown',
]);

const ORM_RESULT_METHODS: ReadonlySet<PropertyKey> = new Set([
  'all',
  'first',
  'firstOrThrow',
  'count',
  'exists',
  'create',
  'createMany',
  'update',
  'updateMany',
  'upsert',
  'delete',
  'deleteMany',
  'aggregate',
]);

/**
 * A client proxy answers `undefined` to these. `then` keeps `await proxy` from
 * treating it as a thenable, and Nest looks for the lifecycle hooks on every
 * provider it manages, which must not be the first use that reaches a pool.
 */
export function isLifecycleProperty(property: PropertyKey): boolean {
  return LIFECYCLE_PROPERTIES.has(property);
}

function normalizeRawValue(value: PostgresRawValue): PostgresRawValue {
  if (typeof value === 'bigint') {
    return value.toString();
  }
  if (BigNumber.isBigNumber(value)) {
    return value.toString();
  }
  if (value instanceof Uint8Array && !Buffer.isBuffer(value)) {
    return Buffer.from(value);
  }
  return value;
}

/**
 * Raw codecs return `bigint` and `Uint8Array` where `pg` returned strings and
 * `Buffer`. Repositories keep their port types by mapping those values back.
 */
export function normalizeRawRows<T extends object>(
  rows: readonly T[],
): readonly T[] {
  return rows.map((source) => {
    const values = source as Record<string, PostgresRawValue>;
    const row: Record<string, PostgresRawValue> = {};
    for (const column of Object.keys(values)) {
      const value = values[column];
      if (value !== undefined) row[column] = normalizeRawValue(value);
    }
    return row as T;
  });
}

/**
 * DML without `RETURNING` has no result set, and Prisma's query path cannot
 * deserialize the empty one, so it goes through `$executeRawUnsafe`.
 */
export function isRowlessWrite(text: string): boolean {
  return (
    (/^\s*(?:INSERT|UPDATE|DELETE)\b/i.test(text) &&
      !/\bRETURNING\b/i.test(text)) ||
    /^\s*(?:SET|LOCK)\b/i.test(text)
  );
}

/**
 * What Prisma reports for a database failure, by the SQLSTATE `pg` would have
 * thrown for it.
 */
const PRISMA_CODE_SQLSTATE: Readonly<Record<string, string>> = {
  P2002: '23505', // unique_violation
  P2003: '23503', // foreign_key_violation
  P2034: '40001', // serialization_failure (write conflict or deadlock)
};

interface PrismaDriverCause {
  readonly originalCode?: string;
  readonly originalMessage?: string;
}

interface PrismaErrorMetadata {
  readonly sqlState?: string;
  readonly driverAdapterError?: {
    readonly cause?: PrismaDriverCause;
  };
}

interface PrismaErrorShape {
  readonly code?: string;
  readonly sqlState?: string;
  readonly message?: string;
  readonly meta?: PrismaErrorMetadata;
}

/**
 * Callers branch on the SQLSTATE `pg` exposes as `error.code`. Prisma 8 raw
 * errors expose `sqlState`; older Prisma model errors use their known codes.
 */
export function postgresError(error: JavaScriptValue): JavaScriptValue {
  if (!isRecord(error)) {
    return error;
  }
  const prismaFailure = error as PrismaErrorShape;
  const metadata = prismaFailure.meta;
  const cause = metadata?.driverAdapterError?.cause;
  const metadataSqlState = metadata?.sqlState;
  const originalCode = cause?.originalCode;
  const prismaCode = prismaFailure.code;
  const sqlState = prismaFailure.sqlState;
  const code =
    typeof sqlState === 'string'
      ? sqlState
      : typeof metadataSqlState === 'string'
        ? metadataSqlState
        : typeof originalCode === 'string'
          ? originalCode
          : typeof prismaCode === 'string'
            ? PRISMA_CODE_SQLSTATE[prismaCode]
            : undefined;
  if (code === undefined) {
    return error;
  }
  const message = cause?.originalMessage ?? prismaFailure.message;
  const text = JSON.stringify(error) as string | undefined;
  return Object.assign(
    internalError(
      typeof message === 'string'
        ? message
        : error instanceof Error
          ? error.message
          : (text ?? ''),
    ),
    { code, cause: error },
  );
}

export interface TransactionGuardOptions {
  /** The error a statement receives when it starts after the callback settled. */
  readonly expired: () => Error;
  /** Translates a failure from a statement still running when the callback settled. */
  readonly mapFailure?: (reason: JavaScriptValue) => JavaScriptValue;
}

/**
 * The ADR-0083 lifetime guard: a transaction handle that cannot be used after
 * its callback settles.
 *
 * Every terminal call the callback starts is tracked, including raw plans and
 * fluent ORM queries. The handle expires when the callback settles, and started
 * calls drain before the runtime commits or rolls back. The callback's error
 * stays primary.
 */
// oxlint-disable typescript/promise-function-async -- the guard preserves original query-promise identity.
export async function runGuardedTransaction<T>(
  transaction: PrismaTransactionClient,
  callback: (guarded: PrismaTransactionClient) => Promise<T>,
  options: TransactionGuardOptions,
): Promise<T> {
  let active = true;
  const inFlight: Promise<JavaScriptValue>[] = [];
  const proxies = new WeakMap<object, object>();

  // Return the tracked promise itself; an async wrapper would add an uncaught rejection.
  const track = <Result>(query: Promise<Result>): Promise<Result> => {
    inFlight.push(query as Promise<JavaScriptValue>);
    void query.catch(() => undefined);
    return query;
  };
  const wrap = <Value>(value: Value): Value => {
    if (
      value === null ||
      value instanceof Date ||
      (typeof value !== 'object' && typeof value !== 'function')
    ) {
      return value;
    }

    const object = value as object;
    const existing = proxies.get(object);
    if (existing !== undefined) return existing as Value;

    const proxy = new Proxy(object, {
      get(target, property) {
        const member = Reflect.get(target, property, target) as JavaScriptValue;
        if (
          target === transaction &&
          (property === 'raw' || property === 'sql')
        ) {
          return member;
        }
        if (property === 'then' && typeof member === 'function') {
          return <Fulfilled = JavaScriptValue, Rejected = JavaScriptValue>(
            onFulfilled?:
              | ((
                  result: JavaScriptValue,
                ) => Fulfilled | PromiseLike<Fulfilled>)
              | null,
            onRejected?:
              | ((reason: JavaScriptValue) => Rejected | PromiseLike<Rejected>)
              | null,
          ) => {
            if (!active) {
              return Promise.reject(options.expired()).then(
                onFulfilled,
                onRejected,
              );
            }
            const query = track(
              new Promise<JavaScriptValue>((resolve, reject) => {
                try {
                  Reflect.apply(member, target, [resolve, reject]);
                } catch (error) {
                  reject(error);
                }
              }),
            );
            return query.then(onFulfilled, onRejected);
          };
        }
        if (typeof member !== 'function') return wrap(member);

        return (...args: JavaScriptValue[]) => {
          if (!active) throw options.expired();
          const result = Reflect.apply(member, target, args) as JavaScriptValue;
          if (
            result !== null &&
            (typeof result === 'object' || typeof result === 'function') &&
            typeof Reflect.get(result, 'then') === 'function' &&
            typeof Reflect.get(result, Symbol.asyncIterator) !== 'function'
          ) {
            return track(Promise.resolve(result));
          }
          if (ORM_RESULT_METHODS.has(property)) return result;
          return wrap(result);
        };
      },
    });
    proxies.set(object, proxy);
    return proxy as Value;
  };
  const guarded = wrap(transaction);

  return (async () => {
    let result!: T;
    let callbackError: { readonly value: JavaScriptValue } | undefined;
    try {
      result = await callback(guarded);
    } catch (error) {
      callbackError = { value: error as JavaScriptValue };
    }
    active = false;

    const settled = await Promise.allSettled(inFlight);
    if (callbackError !== undefined) {
      return Promise.reject(callbackError.value);
    }
    const failed = settled.find(
      (entry): entry is PromiseRejectedResult => entry.status === 'rejected',
    );
    if (failed !== undefined) {
      const reason = failed.reason as JavaScriptValue;
      return Promise.reject(options.mapFailure?.(reason) ?? reason);
    }
    return result;
  })();
}
