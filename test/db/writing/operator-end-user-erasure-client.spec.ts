import type { Pool } from 'pg';

import { createOperatorEndUserErasureClient } from '@/cli/clients/operator/operator-end-user-erasure-client';

import { createTestPool, testDatabaseUrl } from '../shared/database';
import { storeChartUpload } from './support/chart-database';

// #2259: the Operator composition is what a real erasure runs, so its chart
// step must report pending uploads too. With countedErasureStep it dropped
// `pending` and the workflow recorded the step completed while the subject's
// chart row and objects survived.

const ORG = 'org_operator_composition';
const SUBJECT = { organizationId: ORG, endUserId: 'learner-operator' };
const NOW = new Date('2026-12-15T12:00:00Z');
/** Every variable the chart storage reads, cleared so nothing real is hit. */
const SEAWEEDFS_VARIABLES = [
  'SEAWEEDFS_ENDPOINT_URL',
  'SEAWEEDFS_REGION',
  'SEAWEEDFS_CHART_STAGING_BUCKET',
  'SEAWEEDFS_CHART_PUBLIC_BUCKET',
  'AIHUB_CHART_PUBLIC_BASE_URL',
  'SEAWEEDFS_ACCESS_KEY_ID',
  'SEAWEEDFS_SECRET_ACCESS_KEY',
] as const;

describe('operator end-user erasure composition', () => {
  let pool: Pool;
  let client: Awaited<ReturnType<typeof createOperatorEndUserErasureClient>>;
  const savedEnvironment: Record<string, string | undefined> = {};

  beforeAll(async () => {
    pool = createTestPool();
    await pool.query(
      `INSERT INTO organizations (id, name, status) VALUES ($1, $1, 'active')
       ON CONFLICT DO NOTHING`,
      [ORG],
    );
    for (const name of SEAWEEDFS_VARIABLES) {
      savedEnvironment[name] = process.env[name];
      delete process.env[name];
    }
    // The endpoint stays the configured default (the factory accepts no
    // other), and no bucket is set, so the chart storage refuses every
    // delete before it could send one.
    process.env['SEAWEEDFS_ACCESS_KEY_ID'] = 'access';
    process.env['SEAWEEDFS_SECRET_ACCESS_KEY'] = 'secret';
    process.env['NODE_ENV'] = 'test';
    process.env['AIHUB_RUNTIME_SECRET_SOURCE'] = 'env';
    client = await createOperatorEndUserErasureClient({
      controlPlaneDatabaseUrl: testDatabaseUrl(),
      runtimeDatabaseUrl: testDatabaseUrl(),
      runtimeScope: 'production',
    });
  });

  afterAll(async () => {
    await client?.close();
    await pool.end();
    for (const name of SEAWEEDFS_VARIABLES) {
      const value = savedEnvironment[name];
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });

  it('keeps the chart step non-completed and the row when the store refuses', async () => {
    await pool.query(
      'DELETE FROM writing_chart_uploads WHERE organization_id = $1',
      [ORG],
    );
    const upload = await storeChartUpload(
      pool,
      { ...SUBJECT, status: 'published' },
      NOW,
    );

    // No chart buckets are configured, so the real storage refuses the
    // delete and the upload must stay pending instead of reading as erased.
    const outcome = await client.steps.writingChartUploads.eraseBatch(
      SUBJECT,
      10,
    );
    expect(outcome).toEqual({ erased: 0, pending: 1 });
    // The workflow's own executor must not report the step completed.
    await expect(
      client.executors.writing_chart_uploads({
        operationId: 'eue_composition',
        environment: 'production',
        stepName: 'writing_chart_uploads',
        claimToken: '1',
        subject: SUBJECT,
        fenceStartedAt: NOW,
        cursor: undefined,
        attempts: 1,
      }),
    ).resolves.toEqual({
      kind: 'progress',
      evidence: { erased: 0, pending: 1 },
    });

    const kept = await pool.query(
      'SELECT 1 FROM writing_chart_uploads WHERE id = $1',
      [upload.assetId],
    );
    expect(kept.rowCount).toBe(1);
  });
});
