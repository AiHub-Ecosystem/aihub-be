import type { PoolConfig } from 'pg';

import {
  createOperatorPrismaClient,
  createPrismaClient,
  createSharedPrismaClients,
  prismaClientWithClose,
} from './prisma-client';

describe('prismaClientWithClose', () => {
  it('closes the holder without replacing the generated Prisma close method', async () => {
    const holder = createPrismaClient(
      'integration-test',
      'postgres://close-proxy',
    );
    const client = prismaClientWithClose(holder);

    await expect(client.close()).resolves.toBeUndefined();
  });
});

describe('createSharedPrismaClients', () => {
  const equal = 'postgres://shared';
  const distinct = 'postgres://distinct';

  it('opens one client when every role names the same database', async () => {
    const clients = createSharedPrismaClients({
      databaseUrl: equal,
      controlPlaneDatabaseUrl: equal,
      controlPlaneReadDatabaseUrl: equal,
      emailDailyBudgetDatabaseUrl: equal,
    });

    expect(clients.runtime).toBe(clients.controlPlane);
    expect(clients.controlPlane).toBe(clients.controlPlaneRead);
    expect(clients.controlPlaneRead).toBe(clients.emailDailyBudget);

    await clients.close();
  });

  it('opens one client per distinct database when the roles differ', async () => {
    const clients = createSharedPrismaClients({
      databaseScope: 'sandbox',
      databaseUrl: distinct,
      controlPlaneDatabaseUrl: equal,
      controlPlaneReadDatabaseUrl: equal,
      emailDailyBudgetDatabaseUrl: equal,
    });

    expect(clients.runtime).not.toBe(clients.controlPlane);
    expect(clients.controlPlane).toBe(clients.controlPlaneRead);
    expect(clients.runtime.pool.options.application_name).toBe(
      'aihub-be:sandbox:runtime',
    );
    expect(clients.controlPlane.pool.options.application_name).toBe(
      'aihub-be:sandbox:control-plane',
    );

    await clients.close();
  });

  it('keeps each role its own share of a pool the roles have in common', async () => {
    const shared = createSharedPrismaClients({
      databaseUrl: equal,
      controlPlaneDatabaseUrl: equal,
      controlPlaneReadDatabaseUrl: equal,
      emailDailyBudgetDatabaseUrl: equal,
    });
    const split = createSharedPrismaClients({
      databaseUrl: distinct,
      controlPlaneDatabaseUrl: equal,
      controlPlaneReadDatabaseUrl: equal,
      emailDailyBudgetDatabaseUrl: equal,
    });

    // runtime 44 + control-plane 20 + control-plane-read 10 + daily budget 1
    expect(shared.runtime.pool.options.max).toBe(75);
    expect(split.runtime.pool.options.max).toBe(44);
    expect(split.controlPlane.pool.options.max).toBe(31);

    await shared.close();
    await split.close();
  });

  it('uses explicitly approved role caps when the pooler is enabled', async () => {
    const clients = createSharedPrismaClients({
      databaseUrl: equal,
      controlPlaneDatabaseUrl: equal,
      controlPlaneReadDatabaseUrl: equal,
      emailDailyBudgetDatabaseUrl: equal,
      poolConnections: {
        runtime: 3,
        'control-plane': 2,
        'control-plane-read': 4,
        'email-daily-budget': 1,
      },
    });

    expect(clients.runtime.pool.options.max).toBe(10);

    await clients.close();
  });

  it('uses the bounded acquisition and idle timeouts for shared pools', async () => {
    const clients = createSharedPrismaClients({
      databaseUrl: equal,
      controlPlaneDatabaseUrl: equal,
      controlPlaneReadDatabaseUrl: equal,
      emailDailyBudgetDatabaseUrl: equal,
    });

    const pool = clients.runtime.pool;
    // The handshake budget is separate from the 250 ms slot queue (ADR-0088).
    expect(pool.options.connectionTimeoutMillis).toBe(3_000);
    expect(pool.options.idleTimeoutMillis).toBe(30_000);

    await clients.close();
  });

  it('sets server-side timeouts on every shared pool', async () => {
    const clients = createSharedPrismaClients({
      databaseUrl: 'postgres://runtime',
      controlPlaneDatabaseUrl: 'postgres://control-plane',
      controlPlaneReadDatabaseUrl: 'postgres://control-plane-read',
      emailDailyBudgetDatabaseUrl: 'postgres://budget',
    });

    try {
      for (const holder of [
        clients.runtime,
        clients.controlPlane,
        clients.controlPlaneRead,
        clients.emailDailyBudget,
      ]) {
        expect(holder.pool.options.statement_timeout).toBe(4_000);
        expect(holder.pool.options.lock_timeout).toBe(1_000);
        expect(holder.pool.options.idle_in_transaction_session_timeout).toBe(
          10_000,
        );
      }
    } finally {
      await clients.close();
    }
  });

  it('leaves timeout enforcement to PgBouncer for transaction-pooled clients', async () => {
    const clients = createSharedPrismaClients({
      databaseUrl: equal,
      controlPlaneDatabaseUrl: equal,
      controlPlaneReadDatabaseUrl: equal,
      emailDailyBudgetDatabaseUrl: equal,
      databasePoolerEnabled: true,
    });

    try {
      expect(clients.runtime.pool.options.statement_timeout).toBeUndefined();
      expect(clients.runtime.pool.options.lock_timeout).toBeUndefined();
      expect(
        clients.runtime.pool.options.idle_in_transaction_session_timeout,
      ).toBeUndefined();
      expect((clients.runtime.pool.options as PoolConfig).query_timeout).toBe(
        5_000,
      );
      expect(clients.runtime.pool.options.connectionTimeoutMillis).toBe(3_000);
    } finally {
      await clients.close();
    }
  });

  it('checks the shared pool with the supplied timeout', async () => {
    const clients = createSharedPrismaClients({
      databaseUrl: equal,
      controlPlaneDatabaseUrl: equal,
      controlPlaneReadDatabaseUrl: equal,
      emailDailyBudgetDatabaseUrl: equal,
    });

    const query = jest
      .spyOn(clients.runtime.pool, 'query')
      .mockResolvedValue(undefined as never);
    const prismaQuery = jest
      .spyOn(clients.runtime.prisma, 'query')
      .mockResolvedValue([] as never);

    await clients.runtime.checkConnection(750);

    expect(query).toHaveBeenCalledWith({
      text: 'SELECT 1',
      query_timeout: 750,
    });
    expect(prismaQuery).toHaveBeenCalledTimes(1);
    expect(prismaQuery.mock.calls[0]?.[1]?.signal).toBeInstanceOf(AbortSignal);

    await clients.runtime.checkConnection(750);

    expect(query).toHaveBeenCalledTimes(2);
    expect(prismaQuery).toHaveBeenCalledTimes(1);

    await clients.close();
  });

  it('builds no pool for a role without a URL, and fails on first use', async () => {
    const clients = createSharedPrismaClients({
      databaseUrl: undefined,
      controlPlaneDatabaseUrl: equal,
      controlPlaneReadDatabaseUrl: undefined,
      emailDailyBudgetDatabaseUrl: undefined,
    });

    // Handing the client out must not throw: the module graph still builds.
    expect(clients.runtime.prisma).toBeDefined();
    // Nor must the optional `close` probe a repository makes on shutdown.
    expect(Reflect.get(clients.runtime.prisma, 'close')).toBeUndefined();
    expect('close' in clients.runtime.prisma).toBe(false);
    expect('onApplicationShutdown' in clients.runtime.prisma).toBe(false);
    expect(() => clients.runtime.prisma.query({} as never)).toThrow(
      'PostgreSQL is not configured',
    );
    await expect(clients.controlPlaneRead.checkConnection(750)).rejects.toThrow(
      'PostgreSQL is not configured',
    );

    await clients.close();
  });
});

describe('createPrismaClient', () => {
  it('does not create a pool for a blank database URL', async () => {
    const client = createPrismaClient('control-plane', '');

    try {
      expect(() => client.pool).toThrow('PostgreSQL is not configured');
    } finally {
      await client.close();
    }
  });
});

describe('createOperatorPrismaClient', () => {
  it('uses long-running limits instead of the request-path pool limits', async () => {
    const client = createOperatorPrismaClient(
      'runtime',
      'postgres://operator',
      'aihub-be:production:operator:runtime',
    );

    try {
      expect(client.pool.options.statement_timeout).toBe(300_000);
      expect(client.pool.options.lock_timeout).toBe(30_000);
      expect(client.pool.options.idle_in_transaction_session_timeout).toBe(
        60_000,
      );
      expect(client.pool.options.max).toBe(1);
      expect(client.pool.options.application_name).toBe(
        'aihub-be:production:operator:runtime',
      );
    } finally {
      await client.close();
    }
  });
});
