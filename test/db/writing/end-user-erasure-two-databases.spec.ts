import type { Pool } from 'pg';

import { PostgresWritingChartUploadRepository } from '@/modules/writing/chart-uploads/infrastructure/postgres-writing-chart-upload.repository';
import { EraseWritingChartUploads } from '@/modules/writing/public/chart-uploads';
import type { PrismaClient } from '@prisma-client/client';
import {
  createSandboxTestPool,
  createTestPool,
  sandboxTestDatabaseUrl,
} from '../shared/database';
import { createFixturePrismaClient } from '../shared/fixture-prisma-client';
import { ChartBucket } from './support/chart-bucket';

// #2259: the erasure workflow reaches two physical databases, so the real
// chart store is exercised against the Sandbox runtime one, not a single
// shared connection. Object storage stays the in-memory bucket.

const ORGANIZATION_ID = 'org_two_db_erasure';
const END_USER_ID = 'learner-two-db';
const SUBJECT = { organizationId: ORGANIZATION_ID, endUserId: END_USER_ID };

describe('end-user erasure against the Sandbox runtime database', () => {
  let sandbox: Pool;
  let sandboxClient: PrismaClient & { close(): Promise<void> };
  let control: Pool;

  beforeAll(async () => {
    sandbox = createSandboxTestPool();
    control = createTestPool();
    sandboxClient = createFixturePrismaClient(sandboxTestDatabaseUrl());
    for (const pool of [sandbox, control]) {
      await pool.query(
        `INSERT INTO organizations (id, name, status)
         VALUES ($1, $1, 'active') ON CONFLICT DO NOTHING`,
        [ORGANIZATION_ID],
      );
    }
  });

  afterAll(async () => {
    await sandboxClient?.close();
    await sandbox?.end();
    await control?.end();
  });

  it('erases a Sandbox chart upload row and its objects with the real store', async () => {
    const bucket = new ChartBucket();
    const assetId = 'chart_01J00000000000000000000001';
    const stagingKey = `orgs/${ORGANIZATION_ID}/writing/charts/${assetId}/upload`;
    const publishedKey = `orgs/${ORGANIZATION_ID}/writing/charts/${assetId}/published`;
    await sandbox.query(
      `INSERT INTO writing_chart_uploads (
         id, organization_id, end_user_id, environment, staging_key,
         published_key, content_type, byte_size, status, image_url, created_at,
         expires_at, published_at, retention_expires_at, publication_started_at
       ) VALUES ($1, $2, $3, 'sandbox', $4, $5, 'image/png', 1, 'published',
         $6, now() - interval '2 hours', now() - interval '1 hour',
         now() - interval '1 hour', now() + interval '1 hour', NULL)`,
      [
        assetId,
        ORGANIZATION_ID,
        END_USER_ID,
        stagingKey,
        publishedKey,
        `https://s3.wispace.app/charts/${publishedKey}`,
      ],
    );
    bucket.staged.add(stagingKey);
    bucket.published.add(publishedKey);
    const erase = new EraseWritingChartUploads(
      new PostgresWritingChartUploadRepository(sandboxClient),
      bucket.storage(),
      async () => new Date(),
    );

    await expect(erase.execute(SUBJECT, 10)).resolves.toEqual({
      erased: 1,
      pending: 0,
    });
    const { rowCount } = await sandbox.query(
      'SELECT 1 FROM writing_chart_uploads WHERE id = $1',
      [assetId],
    );
    expect(rowCount).toBe(0);
    expect(bucket.published.has(publishedKey)).toBe(false);
    expect(bucket.staged.has(stagingKey)).toBe(false);
  });

  it('retries a chart whose object delete failed, then erases it', async () => {
    const bucket = new ChartBucket();
    const assetId = 'chart_01J00000000000000000000002';
    const stagingKey = `orgs/${ORGANIZATION_ID}/writing/charts/${assetId}/upload`;
    const publishedKey = `orgs/${ORGANIZATION_ID}/writing/charts/${assetId}/published`;
    await sandbox.query(
      `INSERT INTO writing_chart_uploads (
         id, organization_id, end_user_id, environment, staging_key,
         published_key, content_type, byte_size, status, image_url, created_at,
         expires_at, published_at, retention_expires_at, publication_started_at
       ) VALUES ($1, $2, $3, 'sandbox', $4, $5, 'image/png', 1, 'published',
         $6, now() - interval '2 hours', now() - interval '1 hour',
         now() - interval '1 hour', now() + interval '1 hour', NULL)`,
      [
        assetId,
        ORGANIZATION_ID,
        END_USER_ID,
        stagingKey,
        publishedKey,
        `https://s3.wispace.app/charts/${publishedKey}`,
      ],
    );
    bucket.staged.add(stagingKey);
    bucket.published.add(publishedKey);
    bucket.failingDeletes.add(publishedKey);
    const erase = new EraseWritingChartUploads(
      new PostgresWritingChartUploadRepository(sandboxClient),
      bucket.storage(),
      async () => new Date(),
    );

    await expect(erase.execute(SUBJECT, 10)).resolves.toEqual({
      erased: 0,
      pending: 1,
    });
    const kept = await sandbox.query(
      'SELECT 1 FROM writing_chart_uploads WHERE id = $1',
      [assetId],
    );
    expect(kept.rowCount).toBe(1);

    bucket.failingDeletes.clear();
    await expect(erase.execute(SUBJECT, 10)).resolves.toEqual({
      erased: 1,
      pending: 0,
    });
    const gone = await sandbox.query(
      'SELECT 1 FROM writing_chart_uploads WHERE id = $1',
      [assetId],
    );
    expect(gone.rowCount).toBe(0);
  });
});
