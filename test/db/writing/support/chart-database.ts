import type { Pool } from 'pg';

import { PostgresWritingChartUploadRepository } from '@/modules/writing/chart-uploads/infrastructure/postgres-writing-chart-upload.repository';
import { createTestPool, testDatabaseUrl } from '../../shared/database';
import { createFixturePrismaClient } from '../../shared/fixture-prisma-client';

export interface ChartDatabase {
  readonly pool: Pool;
  readonly repository: PostgresWritingChartUploadRepository;
}

/**
 * Opens a pool and a real chart repository before the spec file and closes
 * them after it. Each spec clears its own Organizations' rows.
 */
export function useChartDatabase(): () => ChartDatabase {
  let database: ChartDatabase | undefined;
  let client: ReturnType<typeof createFixturePrismaClient> | undefined;
  beforeAll(() => {
    client = createFixturePrismaClient(testDatabaseUrl());
    database = {
      pool: createTestPool(),
      repository: new PostgresWritingChartUploadRepository(client),
    };
  });
  afterAll(async () => {
    await client?.close();
    await database?.pool.end();
  });
  return () => {
    if (database === undefined) throw new Error('chart database not open');
    return database;
  };
}
