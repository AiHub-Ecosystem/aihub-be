import { Client } from 'pg';

import { databaseUrlsForLane } from '../../../scripts/checks/db-lane/database-targets';
import { withOwnedPostgresDatabase } from '../../../scripts/checks/db-lane/ownership';
import {
  DATABASE_LANE_POSTGRES_TIMEOUTS,
  TEST_DATABASE_NAME,
  adminDatabaseUrl,
  sandboxTestDatabaseUrl,
  testDatabaseUrl,
} from './database';
import { timeDatabasePhase } from './lane-timing';
import { dropTenantIsolationTestRoles } from './tenant-isolation-test-roles';

function databaseUrls(): string[] {
  return databaseUrlsForLane(
    TEST_DATABASE_NAME,
    testDatabaseUrl(),
    sandboxTestDatabaseUrl(),
  );
}

function databaseName(databaseUrl: string): string {
  return new URL(databaseUrl).pathname.slice(1);
}

export default async function globalTeardown(): Promise<void> {
  const admin = new Client({
    connectionString: adminDatabaseUrl(),
    ...DATABASE_LANE_POSTGRES_TIMEOUTS,
  });

  try {
    await timeDatabasePhase('PostgreSQL admin connection', async () =>
      admin.connect(),
    );
    await withOwnedPostgresDatabase(
      admin,
      new URL(adminDatabaseUrl()).pathname.slice(1),
      async () => {
        for (const url of databaseUrls()) {
          const name = databaseName(url);
          await timeDatabasePhase(`test database cleanup (${name})`, async () =>
            admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`),
          );
        }
        if (TEST_DATABASE_NAME === 'aihub_tenant_isolation_lane') {
          await dropTenantIsolationTestRoles(admin);
        }
      },
    );
  } finally {
    await admin.end().catch(() => undefined);
  }
}
