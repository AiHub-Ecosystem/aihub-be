import type { Pool } from 'pg';
import { ulid } from 'ulid';

import { createOperatorEndUserErasureClient } from '@/cli/clients/operator/operator-end-user-erasure-client';

import { createTestPool, testDatabaseUrl } from '../shared/database';
import { storeChartUpload } from '../writing/support/chart-database';

// #2259: the Operator composition is what a real erasure runs, so its chart
// step must report pending uploads too. With countedErasureStep it dropped
// `pending` and the workflow recorded the step completed while the subject's
// chart row and objects survived.

const ORG = 'org_operator_composition';
const SUBJECT = { organizationId: ORG, endUserId: 'learner-operator' };
const NOW = new Date('2026-12-15T12:00:00Z');
/**
 * Every variable the composition reads that this spec changes, cleared (or
 * set) for the run and restored afterwards.
 */
const SEAWEEDFS_VARIABLES = [
  'SEAWEEDFS_ENDPOINT_URL',
  'SEAWEEDFS_REGION',
  'SEAWEEDFS_CHART_STAGING_BUCKET',
  'SEAWEEDFS_CHART_PUBLIC_BUCKET',
  'AIHUB_CHART_PUBLIC_BASE_URL',
  'SEAWEEDFS_ACCESS_KEY_ID',
  'SEAWEEDFS_SECRET_ACCESS_KEY',
  'NODE_ENV',
  'AIHUB_RUNTIME_SECRET_SOURCE',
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
    // No SeaweedFS credential is set, so no S3 client is ever built; with no
    // bucket configured either, the chart storage refuses every delete.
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
    expect(outcome).toEqual({
      erased: 0,
      pending: 1,
      reason_code: 'chart_store_unavailable',
    });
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
      evidence: {
        erased: 0,
        pending: 1,
        reason_code: 'chart_store_unavailable',
      },
    });

    const kept = await pool.query(
      'SELECT 1 FROM writing_chart_uploads WHERE id = $1',
      [upload.assetId],
    );
    expect(kept.rowCount).toBe(1);
  });

  it('runs the Speaking audio step on the composed client', async () => {
    // The composition once merged two repositories with Object.assign, which
    // copies no class method: every subject failed here with a TypeError.
    await expect(
      client.steps.speakingAudio.eraseBatch(SUBJECT, 10),
    ).resolves.toEqual({ erased: 0, pending: 0 });

    // With a row to erase, the store refusal must surface and keep the row.
    const assetId = `aud_${ulid()}`;
    await pool.query(
      `INSERT INTO speaking_audio_assets
         (id, organization_id, end_user_id, environment, object_key,
          content_type, byte_size, accepted_at, retention_expires_at)
       VALUES ($1, $2, $3, 'production', $4, 'audio/wav', 1024,
         now() - interval '1 hour', now() + interval '30 days')`,
      [
        assetId,
        ORG,
        SUBJECT.endUserId,
        `orgs/${ORG}/speaking/${assetId}/original`,
      ],
    );
    try {
      await expect(
        client.steps.speakingAudio.eraseBatch(SUBJECT, 10),
      ).rejects.toMatchObject({ code: 'SPEAKING_AUDIO_STORAGE_UNAVAILABLE' });
      const kept = await pool.query(
        'SELECT 1 FROM speaking_audio_assets WHERE id = $1',
        [assetId],
      );
      expect(kept.rowCount).toBe(1);
    } finally {
      await pool.query('DELETE FROM speaking_audio_assets WHERE id = $1', [
        assetId,
      ]);
    }
  });

  it('keeps the database-only steps working when object storage is misconfigured', async () => {
    // A credential plus an endpoint the factory rejects makes building the
    // chart storage throw. That fault must stay inside the chart step instead
    // of stopping the client from serving the others. A client keeps the chart
    // storage it first built, so the fault needs a client of its own.
    let misconfigured: typeof client | undefined;
    process.env['SEAWEEDFS_ACCESS_KEY_ID'] = 'access';
    process.env['SEAWEEDFS_SECRET_ACCESS_KEY'] = 'secret';
    process.env['SEAWEEDFS_ENDPOINT_URL'] = 'not-a-url';
    try {
      misconfigured = await createOperatorEndUserErasureClient({
        controlPlaneDatabaseUrl: testDatabaseUrl(),
        runtimeDatabaseUrl: testDatabaseUrl(),
        runtimeScope: 'production',
      });
      await expect(
        misconfigured.steps.writingChartUploads.eraseBatch(SUBJECT, 10),
      ).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
      // The other steps still run and report their own batch shape.
      const idempotencyBatch =
        await misconfigured.steps.idempotencyRecords.eraseBatch(SUBJECT, 10);
      expect(typeof idempotencyBatch.erased).toBe('number');
      const usageBatch = await misconfigured.steps.usageRecords.eraseBatch(
        SUBJECT,
        10,
      );
      expect(typeof usageBatch.erased).toBe('number');
    } finally {
      await misconfigured?.close();
      delete process.env['SEAWEEDFS_ACCESS_KEY_ID'];
      delete process.env['SEAWEEDFS_SECRET_ACCESS_KEY'];
      delete process.env['SEAWEEDFS_ENDPOINT_URL'];
    }
  });
});
