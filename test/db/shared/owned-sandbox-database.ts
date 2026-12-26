import { Client, Pool } from 'pg';

import { withOwnedPostgresDatabase } from '../../../scripts/checks/db-lane/ownership';
import { DATABASE_LANE_POSTGRES_TIMEOUTS, adminDatabaseUrl } from './database';
import { DATABASE_LANE_TEMPLATE_NAME } from './database-template';

export const OWNED_SANDBOX_DATABASE = 'aihub_sandbox';

export interface OwnedSandboxDatabase {
  readonly connectionString: string;
  readonly pool: Pool;
  close(): Promise<void>;
}

export async function createOwnedSandboxDatabase(
  purpose: string,
): Promise<OwnedSandboxDatabase> {
  const admin = new Client({
    connectionString: adminDatabaseUrl(),
    ...DATABASE_LANE_POSTGRES_TIMEOUTS,
  });
  await admin.connect();
  let created = false;
  try {
    const existing = await admin.query<{ exists: boolean }>(
      'SELECT EXISTS (SELECT 1 FROM pg_database WHERE datname = $1) AS exists',
      [OWNED_SANDBOX_DATABASE],
    );
    if (existing.rows[0]?.exists === true)
      throw new Error(
        `${purpose} refuses to touch existing database ${OWNED_SANDBOX_DATABASE}; remove it by hand if it is a leftover of an interrupted run`,
      );
    await withOwnedPostgresDatabase(
      admin,
      new URL(adminDatabaseUrl()).pathname.slice(1),
      async () => {
        await admin.query(
          `CREATE DATABASE ${OWNED_SANDBOX_DATABASE} TEMPLATE ${DATABASE_LANE_TEMPLATE_NAME}`,
        );
      },
    );
    created = true;
    const databaseUrl = new URL(adminDatabaseUrl());
    databaseUrl.pathname = `/${OWNED_SANDBOX_DATABASE}`;
    const pool = new Pool({
      connectionString: databaseUrl.toString(),
      max: 4,
      ...DATABASE_LANE_POSTGRES_TIMEOUTS,
    });
    return {
      connectionString: databaseUrl.toString(),
      pool,
      close: async () => {
        try {
          await pool.end();
        } finally {
          try {
            if (created)
              await withOwnedPostgresDatabase(
                admin,
                new URL(adminDatabaseUrl()).pathname.slice(1),
                async () => {
                  await admin.query(
                    `DROP DATABASE IF EXISTS ${OWNED_SANDBOX_DATABASE} WITH (FORCE)`,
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
    await admin.end();
    throw error;
  }
}
