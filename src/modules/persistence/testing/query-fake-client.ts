import type {
  PostgresRawParameter,
  PrismaClient,
  PrismaTransactionClient,
  RawRowCodecs,
} from '@/modules/persistence/persistence.module';

type PrismaQueryPlan = Parameters<PrismaClient['query']>[0];
type PrismaExecutePlan = Parameters<PrismaClient['execute']>[0];
type PrismaRawParameter = PostgresRawParameter;
type PrismaTransactionOptions = Parameters<PrismaClient['transaction']>[1];

type LegacyScalar =
  | string
  | number
  | bigint
  | boolean
  | Date
  | Uint8Array
  | null
  | undefined;
export type QueryResultValue = LegacyScalar | object;
export type QueryResultRows = readonly QueryResultValue[];
type LegacyProxyValue = QueryResultValue | symbol;
type LegacyValue = QueryResultValue;
type LegacyCondition = { readonly [field: string]: LegacyValue };
type PrismaQueryRow = LegacyValue;
type PrismaQueryRows = QueryResultRows;

/** A fake that answers SQL statements and can open transactions over itself. */
export interface QueryHandle {
  query(
    text: string,
    values: readonly PrismaRawParameter[],
    returnsRow?: RawRowCodecs,
  ): Promise<PrismaQueryRows>;
  execute?(
    text: string,
    values: readonly PrismaRawParameter[],
  ): Promise<number>;
}

export interface QueryFake extends QueryHandle {
  transaction?<T>(
    callback: (handle: QueryHandle) => Promise<T>,
    options?: PrismaTransactionOptions,
  ): Promise<T>;
}

export const DEFAULT_EXECUTE_RAW_COUNT = 1;

export function rawParamValue(value: PrismaRawParameter): PrismaRawParameter {
  if (typeof value !== 'object' || value === null) return value;
  const reference = value as {
    readonly kind?: string;
    readonly value?: PrismaRawParameter;
  };
  return reference.kind === 'param-ref' && reference.value !== undefined
    ? reference.value
    : value;
}

interface QueryPlan {
  readonly sql: string;
  readonly params: readonly PrismaRawParameter[];
  readonly returnsRow?: RawRowCodecs;
}

function isLegacyRecord(value: LegacyValue): value is LegacyCondition {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    !(value instanceof Date) &&
    !(value instanceof Uint8Array)
  );
}

function isUniqueWhere(
  model: string,
  where: LegacyCondition | undefined,
): boolean {
  if (where === undefined) return false;
  const keys = Object.keys(where);
  return (
    keys.includes('id') ||
    keys.includes('tokenHash') ||
    (model === 'UserAccountErasureWorkflow' &&
      keys.includes('userAccountId')) ||
    (model === 'OperationSuspension' &&
      keys.includes('operation') &&
      keys.includes('environment')) ||
    (model === 'OrganizationMembership' &&
      keys.includes('organizationId') &&
      keys.includes('userAccountId'))
  );
}

function operationInput(
  modelName: string,
  method: string,
  args: readonly LegacyValue[],
  state: LegacyModelState,
): LegacyModelInput {
  if (method === 'aggregate') {
    return state['where'] === undefined ? {} : { where: state['where'] };
  }
  const input: {
    where?: LegacyCondition;
    data?: LegacyValue;
    create?: LegacyValue;
    update?: LegacyValue;
    select?: Readonly<Record<string, boolean>>;
    include?: LegacyInclude;
    skipDuplicates?: boolean;
  } = {};
  if (state.where !== undefined) {
    const keys = Object.keys(state.where);
    if (
      modelName === 'OperationSuspension' &&
      keys.includes('operation') &&
      keys.includes('environment')
    ) {
      input.where = { operation_environment: state.where };
    } else if (
      modelName === 'OrganizationMembership' &&
      keys.includes('organizationId') &&
      keys.includes('userAccountId')
    ) {
      input.where = { organizationId_userAccountId: state.where };
    } else {
      input.where = state.where;
    }
  }
  if (state['select'] !== undefined) {
    input.select = Object.fromEntries(
      state.select.map((field) => [field, true]),
    );
  }
  if (state.include !== undefined) input.include = state.include;
  if (method === 'create') input.data = args[0];
  else if (method === 'createAll' || method === 'createAndCount') {
    input.data = args[0];
    const options = args[1];
    if (options !== undefined && isLegacyRecord(options)) {
      input.skipDuplicates = options['onConflict'] === 'skip';
    }
  } else if (
    method === 'updateFirst' ||
    method === 'updateAll' ||
    method === 'updateAndCount'
  ) {
    input['data'] = args[0];
  } else if (method === 'upsert' && isLegacyRecord(args[0])) {
    const create = args[0]['create'];
    const conflictOn = args[0]['conflictOn'];
    if (!isLegacyRecord(create) || !Array.isArray(conflictOn)) {
      throw new Error('upsert requires create data and conflict fields');
    }
    const fields = conflictOn.filter(
      (field): field is string => typeof field === 'string',
    );
    input['where'] = {
      [fields.join('_')]: Object.fromEntries(
        fields.flatMap((field) =>
          field in create ? [[field, create[field]]] : [],
        ),
      ),
    };
    input['create'] = create;
    input['update'] = args[0]['update'];
  }
  return input;
}

function legacyWhere(where: LegacyWhere): LegacyCondition {
  if (typeof where !== 'function') return where;
  const expression = (
    condition: LegacyCondition,
  ): LegacyConditionExpression => {
    const result: LegacyConditionExpression = {
      __legacyCondition: condition,
      toWhereExpr: () => result,
      not: () => expression({ NOT: condition }),
    };
    return result;
  };
  const conjunction = (parts: readonly LegacyCondition[]): LegacyCondition => {
    const merged: Record<string, LegacyValue> = {};
    for (const part of parts) {
      for (const [field, value] of Object.entries(part)) {
        if (field in merged) return { AND: parts };
        merged[field] = value;
      }
    }
    return merged;
  };
  const normalize = (condition: LegacyCondition): LegacyCondition => {
    const wrapped = condition['__legacyCondition'];
    if (isLegacyRecord(wrapped)) return wrapped;
    const kind = condition['kind'];
    const expressions = condition['exprs'];
    if ((kind === 'and' || kind === 'or') && Array.isArray(expressions)) {
      const parts = expressions.filter(isLegacyRecord).map(normalize);
      return kind === 'and' ? conjunction(parts) : { OR: parts };
    }
    const andConditions = condition['AND'];
    if (Array.isArray(andConditions))
      return conjunction(andConditions.filter(isLegacyRecord).map(normalize));
    const orConditions = condition['OR'];
    if (Array.isArray(orConditions))
      return {
        ...condition,
        OR: orConditions.filter(isLegacyRecord).map(normalize),
      };
    const notCondition = condition['NOT'];
    if (isLegacyRecord(notCondition))
      return { ...condition, NOT: normalize(notCondition) };
    return condition;
  };
  const fields = new Proxy<Record<string, LegacyField>>(
    {},
    {
      get: (_target, field) => {
        if (typeof field !== 'string') return undefined;
        const compare = (
          operator: string,
          value: LegacyValue,
        ): LegacyCondition =>
          operator === 'eq'
            ? { [field]: value }
            : { [field]: { [operator === 'neq' ? 'not' : operator]: value } };
        return {
          eq: (value: LegacyValue) => expression(compare('eq', value)),
          neq: (value: LegacyValue) => expression(compare('neq', value)),
          in: (values: readonly LegacyValue[]) =>
            expression({ [field]: { in: values } }),
          lt: (value: LegacyValue) => expression(compare('lt', value)),
          lte: (value: LegacyValue) => expression(compare('lte', value)),
          gt: (value: LegacyValue) => expression(compare('gt', value)),
          gte: (value: LegacyValue) => expression(compare('gte', value)),
        };
      },
    },
  );
  const fns = {
    and: (...conditions: readonly LegacyCondition[]) => ({ AND: conditions }),
    or: (...conditions: readonly LegacyCondition[]) => ({ OR: conditions }),
    not: (condition: LegacyCondition) => ({ NOT: condition }),
  };
  return normalize(where(fields, { fns }));
}

function legacyModel(target: object, modelName: string) {
  const delegateName = `${modelName[0]?.toLowerCase() ?? ''}${modelName.slice(1)}`;
  const delegate = Reflect.get(target, delegateName, target) as
    | LegacyModelDelegate
    | undefined;
  const supports = (name: string): boolean =>
    delegate !== undefined &&
    typeof Reflect.get(delegate, name, delegate) === 'function';
  const operation = (name: string): LegacyModelOperation | undefined => {
    if (delegate === undefined) return undefined;
    const candidate = Reflect.get(delegate, name, delegate) as
      | LegacyModelOperation
      | undefined;
    return typeof candidate === 'function' ? candidate : undefined;
  };
  const model = (state: LegacyModelState = {}) =>
    new Proxy(
      {},
      {
        get: (_builder, property) => {
          if (property === 'then') return undefined;
          if (property === 'where')
            return (where: LegacyWhere) =>
              model({ ...state, where: legacyWhere(where) });
          if (property === 'select')
            return (...select: string[]) => model({ ...state, select });
          if (property === 'orderBy')
            return (...orderBy: LegacyOrderBy[]) =>
              model({ ...state, orderBy });
          if (property === 'limit')
            return (limit: number) => model({ ...state, take: limit });
          if (property === 'offset')
            return (offset: number) => model({ ...state, skip: offset });
          const actions: Readonly<Record<string, string>> = {
            first:
              isUniqueWhere(modelName, state['where']) && supports('findUnique')
                ? 'findUnique'
                : supports('findFirst')
                  ? 'findFirst'
                  : 'findUnique',
            all: 'findMany',
            create: 'create',
            createAll: 'createMany',
            createAndCount: 'createMany',
            upsert: 'upsert',
            updateFirst: 'update',
            updateAll: 'updateMany',
            updateAndCount: 'updateMany',
            deleteFirst: 'delete',
            deleteAll: 'deleteMany',
            deleteAndCount: 'deleteMany',
          };
          const action = actions[String(property)];
          if (action === undefined) {
            if (property !== 'aggregate') return undefined;
            return async () => {
              const count = operation('count');
              if (count !== undefined) {
                const result = await count(
                  state.where === undefined ? {} : { where: state.where },
                );
                if (typeof result !== 'number')
                  throw new Error(`${delegateName}.count returned no count`);
                return { count: result };
              }
              const aggregate = operation('aggregate');
              if (aggregate === undefined)
                throw new Error(`${delegateName}.count is unavailable`);
              const result = await aggregate({
                ...(state.where === undefined ? {} : { where: state.where }),
                _count: { _all: true },
              });
              if (!isLegacyRecord(result))
                throw new Error(`${delegateName}.aggregate returned no count`);
              const total = result['_count'];
              if (!isLegacyRecord(total) || typeof total['_all'] !== 'number')
                throw new Error(`${delegateName}.aggregate returned no count`);
              return { count: total['_all'] };
            };
          }
          return async (...args: LegacyValue[]) => {
            const method = operation(action);
            if (method === undefined)
              throw new Error(`${delegateName}.${action} is unavailable`);
            const input = operationInput(
              modelName,
              String(property),
              args,
              state,
            );
            const result = await Reflect.apply(method, delegate, [
              {
                ...input,
                ...(state.orderBy === undefined
                  ? {}
                  : { orderBy: state.orderBy }),
                ...(state.take === undefined ? {} : { take: state.take }),
                ...(state.skip === undefined ? {} : { skip: state.skip }),
              },
            ]);
            if (
              property === 'createAndCount' ||
              property === 'updateAndCount' ||
              property === 'deleteAndCount' ||
              property === 'updateAll' ||
              property === 'deleteAll'
            ) {
              if (typeof result === 'number') return result;
              if (isLegacyRecord(result) && typeof result['count'] === 'number')
                return result['count'];
              throw new Error(`${delegateName}.${action} returned no count`);
            }
            return result;
          };
        },
      },
    );
  return model();
}

type LegacyField = {
  eq(value: LegacyValue): LegacyCondition;
  neq(value: LegacyValue): LegacyCondition;
  in(values: readonly LegacyValue[]): LegacyCondition;
  lt(value: LegacyValue): LegacyCondition;
  lte(value: LegacyValue): LegacyCondition;
  gt(value: LegacyValue): LegacyCondition;
  gte(value: LegacyValue): LegacyCondition;
};
type LegacyConditionExpression = LegacyCondition & {
  readonly __legacyCondition: LegacyCondition;
  toWhereExpr(): LegacyConditionExpression;
  not(): LegacyConditionExpression;
};
type LegacyWherePredicate = (
  fields: Readonly<Record<string, LegacyField>>,
  helpers: {
    fns: {
      and(...conditions: readonly LegacyCondition[]): LegacyCondition;
      or(...conditions: readonly LegacyCondition[]): LegacyCondition;
      not(condition: LegacyCondition): LegacyCondition;
    };
  },
) => LegacyCondition;
type LegacyWhere = LegacyCondition | LegacyWherePredicate;
type LegacyOrderBy =
  | LegacyCondition
  | ((
      fields: Readonly<Record<string, { desc(): LegacyCondition }>>,
    ) => LegacyCondition);
interface LegacyModelState {
  readonly where?: LegacyCondition;
  readonly select?: readonly string[];
  readonly include?: LegacyInclude;
  readonly orderBy?: readonly LegacyOrderBy[];
  readonly take?: number;
  readonly skip?: number;
}
type LegacyInclude = Readonly<
  Record<string, { readonly select: Readonly<Record<string, boolean>> }>
>;
interface LegacyRelationBuilder {
  select(...fields: string[]): object;
}
interface LegacyModelInput {
  readonly where?: LegacyCondition;
  readonly _count?: Readonly<Record<string, boolean>>;
  readonly data?: LegacyValue;
  readonly create?: LegacyValue;
  readonly update?: LegacyValue;
  readonly select?: Readonly<Record<string, boolean>>;
  readonly include?: LegacyInclude;
  readonly orderBy?: LegacyOrderBy | readonly LegacyOrderBy[];
  readonly take?: number;
  readonly skip?: number;
  readonly skipDuplicates?: boolean;
}
type LegacyModelResult = LegacyValue;
type LegacyModelOperation = (
  input: LegacyModelInput,
) => Promise<LegacyModelResult>;
type LegacyModelDelegate = object;
type LegacyUnsafeQuery = (
  text: string,
  ...values: LegacyValue[]
) => Promise<LegacyValue[]>;
type LegacyUnsafeExecute = (
  text: string,
  ...values: LegacyValue[]
) => Promise<number>;
type LegacyTransaction = <T>(
  callback: (transaction: object) => Promise<T>,
  options?: PrismaTransactionOptions,
) => Promise<T>;

function queryPlan(
  strings: TemplateStringsArray,
  values: readonly PrismaRawParameter[],
): QueryPlan {
  let sql = strings[0] ?? '';
  for (let index = 0; index < values.length; index += 1) {
    sql += `$${index + 1}${strings[index + 1] ?? ''}`;
  }
  return { sql, params: values };
}

function statement(plan: PrismaQueryPlan): QueryPlan {
  return plan as QueryPlan;
}

function rawMethods(handle: QueryFake) {
  const toSql = (plan: PrismaQueryPlan) => {
    const { sql, params } = statement(plan);
    return { sql, params };
  };
  return {
    raw: {
      sql: (strings: TemplateStringsArray, ...values: PrismaRawParameter[]) => {
        const plan = queryPlan(strings, values);
        return {
          returnsRow: (returnsRow: RawRowCodecs) => ({
            build: () => ({ ...plan, returnsRow }),
          }),
          affectedCount: () => ({ build: () => plan }),
        };
      },
    },
    toSql,
    query: (plan: PrismaQueryPlan) => {
      const { sql, params, returnsRow } = statement(plan);
      return handle.query(sql, params.map(rawParamValue), returnsRow);
    },
    execute: async (plan: PrismaExecutePlan) => {
      const { sql, params } = statement(plan);
      if (handle.execute !== undefined) {
        return {
          affectedRows: await handle.execute(sql, params.map(rawParamValue)),
        };
      }
      await handle.query(sql, params.map(rawParamValue));
      return { affectedRows: DEFAULT_EXECUTE_RAW_COUNT };
    },
  };
}

/** A Prisma-shaped client whose SQL statements are answered by a fake. */
export function prismaFromQueryFake(fake: QueryFake): PrismaClient {
  return {
    ...rawMethods(fake),
    transaction: async <T>(
      callback: (transaction: PrismaTransactionClient) => Promise<T>,
      options?: PrismaTransactionOptions,
    ): Promise<T> => {
      if (fake.transaction === undefined) {
        throw new Error('This query fake does not open transactions');
      }
      return fake.transaction(
        (handle) =>
          callback({
            ...rawMethods(handle),
            invalidated: false,
          } as object as PrismaTransactionClient),
        options,
      );
    },
  } as object as PrismaClient;
}

/** Adapts a Prisma 7-style unit fake to Prisma 8 raw query plans. */
export function prismaFromLegacyUnsafe<T extends object>(
  legacy: T,
): T & PrismaClient {
  const plainValues = (values: readonly PrismaRawParameter[]) =>
    values.map((value) => rawParamValue(value) as LegacyValue);
  const wrap = <Target extends object>(target: Target): Target => {
    const handle: QueryFake = {
      query: async (text, values) => {
        const query = Reflect.get(target, '$queryRawUnsafe', target) as
          | LegacyUnsafeQuery
          | undefined;
        if (query === undefined)
          throw new Error('Legacy query fake is unavailable');
        return query.call(target, text, ...plainValues(values));
      },
      execute: async (text, values) => {
        const execute = Reflect.get(target, '$executeRawUnsafe', target) as
          | LegacyUnsafeExecute
          | undefined;
        if (execute === undefined)
          throw new Error('Legacy execute fake is unavailable');
        return execute.call(target, text, ...plainValues(values));
      },
    };
    const surface = rawMethods(handle);
    return new Proxy(target, {
      get(owner, property) {
        if (property === 'invalidated') return false;
        if (property === 'raw') return surface.raw;
        if (property === 'query') return surface.query;
        if (property === 'execute') return surface.execute;
        if (property === 'orm')
          return {
            public: new Proxy(
              {},
              {
                get: (_namespace, modelName) =>
                  typeof modelName === 'string'
                    ? legacyModel(target, modelName)
                    : undefined,
              },
            ),
          };
        const value = Reflect.get(owner, property, owner) as LegacyProxyValue;
        if (property === 'transaction' && typeof value === 'function') {
          const transaction = value as LegacyTransaction;
          return <T>(
            callback: (transaction: PrismaTransactionClient) => Promise<T>,
            options?: PrismaTransactionOptions,
          ) =>
            transaction.call(
              owner,
              (nested) => callback(wrap(nested) as PrismaTransactionClient),
              options,
            );
        }
        if (typeof value !== 'function') return value;
        return (...args: LegacyValue[]) =>
          Reflect.apply(value, owner, args) as LegacyValue;
      },
    });
  };

  return wrap(legacy) as T & PrismaClient;
}

export type StatementProbe = {
  readonly kind: 'raw';
  readonly text: string;
  readonly values: readonly PrismaRawParameter[];
};

/** Hooks a real client before each rendered Prisma query or execute plan. */
export function interceptStatements<
  T extends PrismaClient | PrismaTransactionClient,
>(
  prisma: T,
  before: (statement: StatementProbe) => void | Promise<void>,
  after?: (statement: StatementProbe) => void | Promise<void>,
): T {
  const wrap = <Target extends PrismaClient | PrismaTransactionClient>(
    target: Target,
  ): Target =>
    new Proxy(target, {
      get(owner, property) {
        if (property === 'query') {
          return async (plan: PrismaQueryPlan) => {
            const { sql, params } = owner.toSql(plan) as {
              readonly sql: string;
              readonly params: readonly PostgresRawParameter[];
            };
            const probe = { kind: 'raw' as const, text: sql, values: params };
            await before(probe);
            const result = await owner.query(plan);
            await after?.(probe);
            return result;
          };
        }
        if (property === 'execute') {
          return async (plan: PrismaExecutePlan) => {
            const { sql, params } = owner.toSql(plan) as {
              readonly sql: string;
              readonly params: readonly PostgresRawParameter[];
            };
            const probe = { kind: 'raw' as const, text: sql, values: params };
            await before(probe);
            const result = await owner.execute(plan);
            await after?.(probe);
            return result;
          };
        }
        if (property === 'transaction') {
          const transaction = Reflect.get(owner, property, owner);
          if (typeof transaction === 'function')
            return <TResult>(
              callback: (
                transaction: PrismaTransactionClient,
              ) => Promise<TResult>,
              options?: PrismaTransactionOptions,
            ) =>
              transaction.call(
                owner,
                (nested: PrismaTransactionClient) => callback(wrap(nested)),
                options,
              );
        }
        return Reflect.get(owner, property, owner);
      },
    });

  return wrap(prisma);
}

export interface ScriptedStatement {
  readonly name: string;
  readonly args: readonly ScriptedArgument[];
  readonly transaction: number;
}

type ScriptedArgument = PrismaQueryRow;

const DEFAULT_ANSWERS: Readonly<Record<string, PrismaQueryRow>> = {
  execute: DEFAULT_EXECUTE_RAW_COUNT,
  query: [],
  aggregate: { count: 0 },
  findFirst: null,
  findUnique: null,
  findFirstOrThrow: {},
  findUniqueOrThrow: {},
  findMany: [],
  create: {},
  createMany: 1,
  update: {},
  updateMany: 1,
  upsert: {},
  delete: {},
  deleteMany: 1,
};

/** A deterministic SQL fake that records the transaction for each statement. */
export class ScriptedPrisma {
  readonly statements: ScriptedStatement[] = [];
  outside: PrismaQueryRow[] = [];
  inside: PrismaQueryRow[] = [];
  failure: Error | PrismaQueryRow | undefined;
  statementFailure: Error | undefined;
  opened = 0;
  readonly transactionOptions: Array<PrismaTransactionOptions | undefined> = [];

  private answer(
    queue: readonly PrismaQueryRow[],
    position: number,
    action: string,
  ): PrismaQueryRow {
    const scripted = queue[position];
    const answer = scripted === undefined ? DEFAULT_ANSWERS[action] : scripted;
    const resolved = answer === undefined ? {} : answer;
    if (
      ['createMany', 'deleteMany', 'updateMany'].includes(action) &&
      isLegacyRecord(resolved) &&
      typeof resolved['count'] === 'number'
    ) {
      return resolved['count'];
    }
    if (action === 'aggregate' && typeof resolved === 'number') {
      return { count: resolved };
    }
    return resolved;
  }

  private surface(
    queue: () => readonly PrismaQueryRow[],
    transaction: () => number,
  ) {
    let position = 0;
    const record = (
      text: string,
      values: readonly ScriptedArgument[],
      action: string,
    ) => {
      if (this.statementFailure !== undefined) {
        const failure = this.statementFailure;
        this.statementFailure = undefined;
        throw failure;
      }
      this.statements.push({
        name: text,
        args: values,
        transaction: transaction(),
      });
      return this.answer(queue(), position++, action);
    };
    const fake: QueryFake = {
      query: async (text, values) => {
        const plainValues = values.map(rawParamValue);
        if (text === 'SELECT clock_timestamp() AS now') {
          this.statements.push({
            name: text,
            args: plainValues,
            transaction: transaction(),
          });
          return [{ now: new Date('2026-09-19T00:00:00.000Z') }];
        }
        return record(text, plainValues, 'query') as PrismaQueryRows;
      },
      execute: async (text, values) =>
        record(text, values.map(rawParamValue), 'execute') as number,
    };
    const model = (modelName: string, state: LegacyModelState = {}) =>
      new Proxy(
        {},
        {
          get: (_target, property) => {
            if (typeof property !== 'string' || property === 'then')
              return undefined;
            if (property === 'where') {
              return (where: LegacyWhere) =>
                model(modelName, { ...state, where: legacyWhere(where) });
            }
            if (property === 'select')
              return (...select: string[]) =>
                model(modelName, { ...state, select });
            if (property === 'include')
              return (
                relationName: string,
                configure: (relation: LegacyRelationBuilder) => object,
              ) => {
                let selectedFields: Readonly<Record<string, boolean>> = {};
                const relation: LegacyRelationBuilder = {
                  select: (...fields) => {
                    selectedFields = Object.fromEntries(
                      fields.map((field) => [field, true]),
                    );
                    return relation;
                  },
                };
                configure(relation);
                return model(modelName, {
                  ...state,
                  include: {
                    ...state.include,
                    [relationName]: { select: selectedFields },
                  },
                });
              };
            if (
              property === 'orderBy' ||
              property === 'limit' ||
              property === 'offset' ||
              property === 'with' ||
              property === 'variant' ||
              property === 'distinct'
            ) {
              return (...orderBy: LegacyOrderBy[]) =>
                model(modelName, { ...state, orderBy });
            }
            const actions: Readonly<Record<string, string>> = {
              first: isUniqueWhere(modelName, state['where'])
                ? 'findUnique'
                : 'findFirst',
              firstOrThrow: isUniqueWhere(modelName, state['where'])
                ? 'findUniqueOrThrow'
                : 'findFirstOrThrow',
              all: 'findMany',
              create: 'create',
              createAll: 'createMany',
              createAndCount: 'createMany',
              upsert: 'upsert',
              updateFirst: 'update',
              updateAll: 'updateMany',
              updateAndCount: 'updateMany',
              deleteFirst: 'delete',
              deleteAll: 'deleteMany',
              deleteAndCount: 'deleteMany',
              aggregate: 'aggregate',
            };
            const action = actions[property];
            if (action === undefined) return undefined;
            return (...args: LegacyValue[]) => {
              const input = operationInput(modelName, property, args, state);
              const traceModel = `${modelName[0]?.toLowerCase() ?? ''}${modelName.slice(1)}`;
              return record(`${traceModel}.${action}`, [input], action);
            };
          },
        },
      );
    const orm = new Proxy(
      {},
      {
        get: (_target, namespace) =>
          namespace === 'public'
            ? new Proxy(
                {},
                {
                  get: (_public, modelName) =>
                    typeof modelName === 'string'
                      ? model(modelName)
                      : undefined,
                },
              )
            : undefined,
      },
    );
    return { ...rawMethods(fake), orm };
  }

  client(): PrismaClient {
    const outside = this.surface(
      () => this.outside,
      () => 0,
    );
    return {
      ...outside,
      transaction: async <T>(
        callback: (tx: PrismaTransactionClient) => Promise<T>,
        options?: PrismaTransactionOptions,
      ) => {
        if (this.failure !== undefined) throw this.failure;
        this.transactionOptions.push(options);
        const transaction = ++this.opened;
        const queue = this.inside;
        this.inside = [];
        return callback({
          ...this.surface(
            () => queue,
            () => transaction,
          ),
          invalidated: false,
        } as object as PrismaTransactionClient);
      },
    } as object as PrismaClient;
  }
}
