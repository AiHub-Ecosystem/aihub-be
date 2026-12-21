import type { Pool } from 'pg';
import { ulid } from 'ulid';

import type { ErasureEnvironment } from '@/modules/privacy/domain/end-user-erasure-steps';
import {
  writingChartPublishedKey,
  writingChartStagingKey,
} from '@/modules/writing/chart-uploads/domain/writing-chart-upload';
import { PostgresWritingChartUploadRepository } from '@/modules/writing/chart-uploads/infrastructure/postgres-writing-chart-upload.repository';
import { createTestPool, testDatabaseUrl } from '../../shared/database';
import { createFixturePrismaClient } from '../../shared/fixture-prisma-client';

export interface ChartDatabase {
  readonly pool: Pool;
  readonly repository: PostgresWritingChartUploadRepository;
}

export interface ChartUploadSeed {
  readonly organizationId: string;
  readonly endUserId: string;
  readonly environment?: Exclude<ErasureEnvironment, 'control_plane'>;
  readonly status: 'open' | 'rejected' | 'publishing' | 'published';
  readonly expiresAt?: Date;
  readonly publicationStartedAt?: Date | null;
}

export interface StoredChartUpload {
  readonly assetId: string;
  readonly stagingKey: string;
  readonly publishedKey: string;
}

/**
 * Inserts one chart upload row directly, so a spec controls status and
 * timestamps without driving the upload flow, and returns its keys.
 */
export async function storeChartUpload(
  pool: {
    query(text: string, values: readonly unknown[]): Promise<unknown>;
  },
  input: ChartUploadSeed,
  now: Date,
): Promise<StoredChartUpload> {
  const assetId = `chart_${ulid(now.getTime() - 2 * 60 * 60_000)}`;
  const stagingKey = writingChartStagingKey(assetId);
  const publishedKey = writingChartPublishedKey(assetId);
  const published = input.status === 'published';
  await pool.query(
    `INSERT INTO writing_chart_uploads (
       id, organization_id, end_user_id, environment, staging_key,
       published_key, content_type, byte_size, status, image_url, created_at,
       expires_at, published_at, retention_expires_at, publication_started_at
     ) VALUES ($1, $2, $3, $4, $5, $6, 'image/png', 1, $7, $8, $9, $10, $11, $12, $13)`,
    [
      assetId,
      input.organizationId,
      input.endUserId,
      input.environment ?? 'production',
      stagingKey,
      publishedKey,
      input.status,
      published ? `https://s3.wispace.app/charts/${publishedKey}` : null,
      new Date(now.getTime() - 2 * 60 * 60_000),
      input.expiresAt ?? new Date(now.getTime() - 60 * 60_000),
      published ? new Date(now.getTime() - 60 * 60_000) : null,
      published ? new Date(now.getTime() + 60 * 60_000) : null,
      input.publicationStartedAt ?? null,
    ],
  );
  return { assetId, stagingKey, publishedKey };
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
