import { Client, Pool } from 'pg';

import { withOwnedPostgresDatabase } from '../../../scripts/checks/db-lane/ownership';
import { DATABASE_LANE_POSTGRES_TIMEOUTS, adminDatabaseUrl } from './database';
import { DATABASE_LANE_TEMPLATE_NAME } from './database-template';

export const OWNED_SANDBOX_DATABASE = 'aihub_sandbox';

export interface OwnedSandboxDatabase {
  readonly connectionString: string;
  readonly pool: Pool;
  closeConnections(): Promise<void>;
  reopen(): void;
  close(): Promise<void>;
}

interface OwnedDatabaseOptions {
  readonly databaseName?: string;
  readonly templateName?: string;
}

export async function createOwnedSandboxDatabase(
  purpose: string,
  options: OwnedDatabaseOptions = {},
): Promise<OwnedSandboxDatabase> {
  const databaseName = options.databaseName ?? OWNED_SANDBOX_DATABASE;
  const templateName = options.templateName ?? DATABASE_LANE_TEMPLATE_NAME;
  if (!/^[a-z][a-z0-9_]*$/.test(databaseName))
    throw new Error(`${purpose} has an invalid owned database name`);
  if (!/^[a-z][a-z0-9_]*$/.test(templateName))
    throw new Error(`${purpose} has an invalid template database name`);
  const admin = new Client({
    connectionString: adminDatabaseUrl(),
    ...DATABASE_LANE_POSTGRES_TIMEOUTS,
  });
  await admin.connect();
  let created = false;
  try {
    const existing = await admin.query<{ exists: boolean }>(
      'SELECT EXISTS (SELECT 1 FROM pg_database WHERE datname = $1) AS exists',
      [databaseName],
    );
    if (existing.rows[0]?.exists === true)
      throw new Error(
        `${purpose} refuses to touch existing database ${databaseName}; remove it by hand if it is a leftover of an interrupted run`,
      );
    await withOwnedPostgresDatabase(
      admin,
      new URL(adminDatabaseUrl()).pathname.slice(1),
      async () => {
        await admin.query(
          `CREATE DATABASE ${databaseName} TEMPLATE ${templateName}`,
        );
      },
    );
    created = true;
    const databaseUrl = new URL(adminDatabaseUrl());
    databaseUrl.pathname = `/${databaseName}`;
    let pool: Pool | undefined = new Pool({
      connectionString: databaseUrl.toString(),
      max: 4,
      ...DATABASE_LANE_POSTGRES_TIMEOUTS,
    });
    const closeConnections = async () => {
      const current = pool;
      pool = undefined;
      // pg-pool resolves end() before its sockets close, so the forced drop can
      // still terminate a leaving backend; only that error is expected here.
      current?.on('error', (error: Error & { code?: string }) => {
        if (error.code !== '57P01') throw error;
      });
      await current?.end();
    };
    const reopen = () => {
      if (pool !== undefined)
        throw new Error(`${purpose} already has open database connections`);
      pool = new Pool({
        connectionString: databaseUrl.toString(),
        max: 4,
        ...DATABASE_LANE_POSTGRES_TIMEOUTS,
      });
    };
    return {
      connectionString: databaseUrl.toString(),
      get pool() {
        if (pool === undefined)
          throw new Error(`${purpose} database connections are closed`);
        return pool;
      },
      closeConnections,
      reopen,
      close: async () => {
        try {
          await closeConnections();
        } finally {
          try {
            if (created)
              await withOwnedPostgresDatabase(
                admin,
                new URL(adminDatabaseUrl()).pathname.slice(1),
                async () => {
                  await admin.query(
                    `DROP DATABASE IF EXISTS ${databaseName} WITH (FORCE)`,
                  );
                },
              );
          } finally {
            await admin.end();
          }
        }
      },
    };
  } catch (error) {
    try {
      if (created)
        await withOwnedPostgresDatabase(
          admin,
          new URL(adminDatabaseUrl()).pathname.slice(1),
          async () => {
            await admin.query(
              `DROP DATABASE IF EXISTS ${databaseName} WITH (FORCE)`,
            );
          },
        );
    } finally {
      await admin.end();
    }
    throw error;
  }
}
