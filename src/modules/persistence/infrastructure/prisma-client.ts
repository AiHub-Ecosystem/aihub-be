import { internalError } from '@/common/errors/app-error';
import { isRecord } from '@/common/is-record';
import type { QueryConfig } from 'pg';

import type {
  PostgresConnectionRole,
  PostgresPoolName,
} from '@/common/observability/metrics/metrics';
import {
  OPERATOR_POSTGRES_TIMEOUTS,
  type PostgresTimeouts,
  checkPostgresPoolConnection,
  createPostgresPool,
  postgresPoolOptions,
} from '@/common/postgres/postgres-pool';
import type {
  PrismaClientHolder,
  PrismaClientUrls,
  SharedPrismaClients,
} from './persistence-client';
import { isLifecycleProperty } from './prisma-raw';
import { type PrismaClient, createPrismaRuntime } from './prisma-runtime';

/**
 * The shared Prisma clients (ADR-0088, #81).
 *
 * General roles share one pool per distinct URL rather than one per module.
 * An explicitly configured admission pool reserves part of its URL's budget.
 *
 * Nothing here reads the environment. Nest passes validated configuration and
 * CLI composition roots pass an explicit URL, so a command can only reach a
 * database the runtime secrets named.
 */

/**
 * What each role replaces. On the way in, every module opened a pool of its own;
 * a role now holds the sum of the pools of the modules it serves, so merging
 * roles into one pool keeps the concurrency they had apart:
 *
 * - `runtime`: Auth 10, Idempotency 10, Metering 10, Avatar 5, Speaking audio 5,
 *   Sandbox budget 4.
 * - `control-plane`: the Identity write pool (10) and the one transaction
 *   runner that replaces the Identity repositories' own clients (10).
 * - `control-plane-read`: the Identity read pool (10).
 * - `email-daily-budget`: the single shared account-budget row.
 *
 * #383 owns tuning; `aihub_postgres_pool_waiting` is the signal.
 */
type PrismaClientRole = PostgresConnectionRole | 'integration-test';

const POOL_CONNECTIONS: Readonly<Record<PrismaClientRole, number>> = {
  runtime: 44,
  'control-plane': 20,
  'control-plane-read': 10,
  'email-daily-budget': 1,
  'integration-test': 10,
};

interface PrismaClientOptions {
  readonly max?: number;
  readonly poolName?: PostgresPoolName;
  readonly applicationName?: string;
  readonly transactionPoolerEnabled?: boolean;
  readonly poolConnections?: Partial<Record<PostgresConnectionRole, number>>;
  readonly roles?: readonly PostgresConnectionRole[];
  readonly timeouts?: PostgresTimeouts;
}

export function createPrismaClient(
  role: PrismaClientRole,
  databaseUrl: string,
  options: PrismaClientOptions = {},
): PrismaClientHolder {
  if (databaseUrl.trim().length === 0) {
    return unconfiguredPrismaClient();
  }

  const roles = options.roles ?? (role === 'integration-test' ? [] : [role]);
  const connections =
    options.max ??
    (roles.length === 0
      ? POOL_CONNECTIONS[role]
      : roles.reduce(
          (sum, served) =>
            sum +
            (options.poolConnections?.[served] ?? POOL_CONNECTIONS[served]),
          0,
        ));
  const pool = createPostgresPool(
    options.poolName ?? role,
    postgresPoolOptions(
      databaseUrl,
      connections,
      options.timeouts,
      options.transactionPoolerEnabled,
      options.applicationName,
    ),
    roles,
  );
  const prisma = createPrismaRuntime(pool);
  let prismaContractChecked = false;

  return {
    prisma,
    pool,
    checkConnection: async (timeoutMs) => {
      await checkPostgresPoolConnection(pool, timeoutMs);
      if (prismaContractChecked) return;
      await prisma.query(
        prisma.raw.sql`SELECT 1 AS ready`
          .returnsRow({ ready: 'pg/int4@1' })
          .build(),
        { signal: AbortSignal.timeout(timeoutMs) },
      );
      prismaContractChecked = true;
    },
    currentDatabase: async (timeoutMs) => {
      // pg reads query_timeout at runtime; @types/pg only declares it on
      // PoolConfig, as in checkPostgresPoolConnection.
      const { rows } = await pool.query({
        text: 'SELECT current_database() AS name',
        query_timeout: timeoutMs,
      } as QueryConfig);
      const name = isRecord(rows[0]) ? rows[0]['name'] : undefined;
      if (typeof name !== 'string') {
        throw internalError('current_database() returned no name');
      }
      return name;
    },
    close: async () => {
      await prisma.close();
      await pool.end();
    },
  };
}

export function createOperatorPrismaClient(
  role: PrismaClientRole,
  databaseUrl: string,
  applicationName: string,
): PrismaClientHolder {
  return createPrismaClient(role, databaseUrl, {
    max: 1,
    applicationName,
    timeouts: OPERATOR_POSTGRES_TIMEOUTS,
  });
}

/** Exposes a holder's lifecycle method without replacing Prisma's own close. */
export function prismaClientWithClose(
  holder: PrismaClientHolder,
): PrismaClient & { close(): Promise<void> } {
  return new Proxy({} as PrismaClient & { close(): Promise<void> }, {
    has(_target, property) {
      return property === 'close' || property in holder.prisma;
    },
    get(_target, property) {
      if (property === 'close') return async () => await holder.close();
      const value = holder.prisma[property as keyof PrismaClient];
      if (typeof value !== 'function') return value;
      return value.bind(holder.prisma);
    },
  });
}

/**
 * A client whose first use, not its construction, resolves the real one. A
 * deployment without a control-plane URL still has to assemble the module
 * graph, so a role without a URL hands out this and fails when it is used.
 */
function deferPrismaClient(getPrisma: () => PrismaClient): PrismaClient {
  // `close` is probed by repositories that close a client they were handed,
  // as `this.client.close?.()` or `'close' in this.client`. A shared client
  // has none, and probing an unconfigured one must not be the first use that
  // fails, or shutting down a database-free application throws.
  const isProbe = (property: PropertyKey): boolean =>
    isLifecycleProperty(property) || property === 'close';

  return new Proxy({} as PrismaClient, {
    has(_target, property) {
      if (isProbe(property)) {
        return false;
      }
      return property in getPrisma();
    },
    get(_target, property) {
      if (isProbe(property)) {
        return undefined;
      }
      const prisma = getPrisma();
      const value: unknown = Reflect.get(prisma, property, prisma);
      if (typeof value !== 'function') {
        return value;
      }
      const bound: unknown = value.bind(prisma);
      return bound;
    },
  });
}

/**
 * Same first-use failure as the clients this replaces: no pool is built until a
 * URL names one, so a unit test cannot reach whatever PostgreSQL answers on the
 * default host.
 */
function unconfiguredPrismaClient(): PrismaClientHolder {
  const unconfigured = (): never => {
    throw internalError('PostgreSQL is not configured');
  };

  return {
    prisma: deferPrismaClient(unconfigured),
    get pool(): never {
      return unconfigured();
    },
    checkConnection: async () => unconfigured(),
    currentDatabase: async () => unconfigured(),
    close: async () => undefined,
  };
}

/**
 * General clients share one pool per URL. An explicitly configured admission
 * reservation is carved from its URL's existing cap, not added to the budget.
 * The first general role names that pool's metric label.
 */
export function createSharedPrismaClients(
  urls: PrismaClientUrls,
): SharedPrismaClients {
  const pools = new Map<string, PrismaClientHolder>();

  const roleUrls: readonly (readonly [
    PostgresConnectionRole,
    string | undefined,
  ])[] = [
    ['runtime', urls.databaseUrl],
    ['control-plane', urls.controlPlaneDatabaseUrl],
    ['control-plane-read', urls.controlPlaneReadDatabaseUrl],
    ['email-daily-budget', urls.emailDailyBudgetDatabaseUrl],
  ];
  const rolesFor = (url: string): readonly PostgresConnectionRole[] =>
    roleUrls.flatMap(([role, candidate]) => (candidate === url ? [role] : []));
  const connectionsFor = (url: string): number =>
    rolesFor(url).reduce(
      (sum, role) =>
        sum + (urls.poolConnections?.[role] ?? POOL_CONNECTIONS[role]),
      0,
    );
  const reserved = urls.admissionConnections;
  // Keep Production reads on the writer; Sandbox uses its restricted login.
  const admissionUrl =
    urls.databaseScope === 'sandbox'
      ? urls.controlPlaneReadDatabaseUrl
      : urls.controlPlaneDatabaseUrl;
  if (reserved !== undefined) {
    if (
      roleUrls.some(([role]) => {
        const cap = urls.poolConnections?.[role];
        return cap === undefined || !Number.isSafeInteger(cap) || cap < 1;
      })
    ) {
      throw internalError(
        'PostgreSQL admission reservation requires explicit pool caps',
      );
    }
    if (
      !Number.isSafeInteger(reserved) ||
      reserved < 1 ||
      admissionUrl === undefined ||
      admissionUrl.trim().length === 0 ||
      !Number.isSafeInteger(connectionsFor(admissionUrl)) ||
      reserved >= connectionsFor(admissionUrl)
    ) {
      throw internalError('PostgreSQL admission reservation is invalid');
    }
  }

  const holderFor = (
    role: PostgresConnectionRole,
    databaseUrl: string | undefined,
  ): PrismaClientHolder => {
    if (databaseUrl === undefined || databaseUrl.trim().length === 0) {
      return unconfiguredPrismaClient();
    }

    const existing = pools.get(databaseUrl);
    if (existing !== undefined) {
      return existing;
    }

    const created = createPrismaClient(role, databaseUrl, {
      roles: rolesFor(databaseUrl),
      max:
        connectionsFor(databaseUrl) -
        (reserved !== undefined && databaseUrl === admissionUrl ? reserved : 0),
      ...(urls.databaseScope === undefined
        ? {}
        : { applicationName: `aihub-be:${urls.databaseScope}:${role}` }),
      ...(urls.databasePoolerEnabled === undefined
        ? {}
        : { transactionPoolerEnabled: urls.databasePoolerEnabled }),
    });
    pools.set(databaseUrl, created);
    return created;
  };

  const runtime = holderFor('runtime', urls.databaseUrl);
  const controlPlane = holderFor('control-plane', urls.controlPlaneDatabaseUrl);
  const controlPlaneRead = holderFor(
    'control-plane-read',
    urls.controlPlaneReadDatabaseUrl,
  );
  const emailDailyBudget = holderFor(
    'email-daily-budget',
    urls.emailDailyBudgetDatabaseUrl,
  );
  const admission =
    reserved !== undefined && admissionUrl !== undefined
      ? createPrismaClient(
          urls.databaseScope === 'sandbox'
            ? 'control-plane-read'
            : 'control-plane',
          admissionUrl,
          {
            poolName: 'admission',
            max: reserved,
            roles: [],
            applicationName:
              'aihub-be:' + (urls.databaseScope ?? 'production') + ':admission',
            transactionPoolerEnabled: urls.databasePoolerEnabled ?? false,
          },
        )
      : urls.databaseScope === 'sandbox'
        ? controlPlaneRead
        : controlPlane;

  return {
    admission,
    runtime,
    controlPlane,
    controlPlaneRead,
    emailDailyBudget,
    close: async () => {
      for (const holder of new Set([...pools.values(), admission])) {
        await holder.close();
      }
    },
  };
}
