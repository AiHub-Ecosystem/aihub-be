import type { Pool } from 'pg';

import { createOperatorEndUserErasureClient } from '@/cli/clients/operator/operator-end-user-erasure-client';
import {
  createSandboxTestPool,
  createTestPool,
  testDatabaseUrl,
} from '../shared/database';
import { storeChartUpload } from '../writing/support/chart-database';

// #2259: the Operator composition is what a real erasure runs, so its chart
// step must report pending uploads too. With countedErasureStep it dropped
// `pending` and the workflow recorded the step completed while the subject's
// chart row and objects survived.

const ORG = 'org_operator_composition';
const SUBJECT = { organizationId: ORG, endUserId: 'learner-operator' };
const NOW = new Date('2026-12-15T12:00:00Z');

describe('operator end-user erasure composition', () => {
  let pool: Pool;
  let sandboxPool: Pool;
  let client: Awaited<ReturnType<typeof createOperatorEndUserErasureClient>>;

  beforeAll(async () => {
    pool = createTestPool();
    sandboxPool = createSandboxTestPool();
    for (const target of [pool, sandboxPool]) {
      await target.query(
        `INSERT INTO organizations (id, name, status) VALUES ($1, $1, 'active')
         ON CONFLICT DO NOTHING`,
        [ORG],
      );
    }
    process.env['NODE_ENV'] = 'test';
    process.env['AIHUB_RUNTIME_SECRET_SOURCE'] = 'env';
    process.env['SEAWEEDFS_ACCESS_KEY_ID'] = 'access';
    process.env['SEAWEEDFS_SECRET_ACCESS_KEY'] = 'secret';
    client = await createOperatorEndUserErasureClient({
      controlPlaneDatabaseUrl: testDatabaseUrl(),
      runtimeDatabaseUrl: testDatabaseUrl(),
      runtimeScope: 'production',
    });
  });

  afterAll(async () => {
    await client?.close();
    await pool.end();
    await sandboxPool.end();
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

    const kept = await pool.query(
      'SELECT 1 FROM writing_chart_uploads WHERE id = $1',
      [upload.assetId],
    );
    expect(kept.rowCount).toBe(1);
  });
});
