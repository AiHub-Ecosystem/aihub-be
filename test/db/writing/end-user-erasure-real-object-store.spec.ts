import { ulid } from 'ulid';

import type { S3Client } from '@aws-sdk/client-s3';

import {
  endUserErasureStepExecutors,
  reportedErasureStep,
} from '@/modules/privacy/application/end-user-erasure-step-executors';
import type { StepClaim } from '@/modules/privacy/application/end-user-erasure.port';
import type { ErasureStepName } from '@/modules/privacy/domain/end-user-erasure-steps';
import { PostgresSpeakingAudioErasureRepository } from '@/modules/speaking/audio/infrastructure/postgres-speaking-audio-erasure.repository';
import { S3SpeakingAudioAssetStorage } from '@/modules/speaking/audio/infrastructure/s3-speaking-audio-asset.storage';
import { EraseSpeakingAudio } from '@/modules/speaking/public/speaking-audio-upload-sweep';
import { PostgresWritingChartUploadRepository } from '@/modules/writing/chart-uploads/infrastructure/postgres-writing-chart-upload.repository';
import { S3WritingChartUploadStorage } from '@/modules/writing/chart-uploads/infrastructure/s3-writing-chart-upload.storage';
import { EraseWritingChartUploads } from '@/modules/writing/public/chart-uploads';

import { erasureStepFixture } from '../../support/privacy/end-user-erasure-step-fixture';
import { createTestPool, testDatabaseUrl } from '../shared/database';
import { createFixturePrismaClient } from '../shared/fixture-prisma-client';
import {
  OBJECT_STORE_BUCKETS,
  OBJECT_STORE_ENDPOINT,
  deleteObjectIfPresent,
  describeWithObjectStore,
  ensureBuckets,
  objectExists,
  objectStoreClient,
  objectStoreClientAt,
  putObject,
} from '../shared/object-store';
import { storeChartUpload } from './support/chart-bucket';

// #2259: the chart and audio erasure steps against a real S3-compatible
// store, not the in-memory bucket. Runs in the database lane with
// OBJECT_STORE_TEST_ENDPOINT set (docs/agents/verification.md).

const ORG = 'org_real_object_erasure';
const OTHER_ORG = 'org_real_object_erasure_other';
const USER = 'learner-real-object';
const OTHER_USER = 'learner-real-object-other';
const SUBJECT = { organizationId: ORG, endUserId: USER };
const NOW = new Date('2026-12-15T12:00:00Z');

describeWithObjectStore('erasure steps against a real object store', () => {
  const pool = createTestPool();
  const client = createFixturePrismaClient(testDatabaseUrl());
  const audioRepository = new PostgresSpeakingAudioErasureRepository(client);
  // A skipped suite still runs its describe body, so the store client and the
  // adapters it configures are built only when the suite runs.
  let s3: S3Client;
  let chartStorage: S3WritingChartUploadStorage;
  let audioStorage: S3SpeakingAudioAssetStorage;
  let chartErasure: EraseWritingChartUploads;
  let audioErasure: EraseSpeakingAudio;
  /** The workflow's own step executors, bound to the real stores above. */
  const executors = () =>
    endUserErasureStepExecutors(
      erasureStepFixture({
        writingChartUploads: reportedErasureStep(
          async (subject, limit) => await chartErasure.execute(subject, limit),
        ),
        speakingAudio: reportedErasureStep(
          async (subject, limit) => await audioErasure.execute(subject, limit),
        ),
      }),
    );
  const claim = (name: ErasureStepName): StepClaim => ({
    operationId: 'eue_object_store',
    environment: 'production',
    stepName: name,
    claimToken: '1',
    subject: SUBJECT,
    fenceStartedAt: NOW,
    cursor: undefined,
    attempts: 1,
  });

  beforeAll(async () => {
    s3 = objectStoreClient();
    chartStorage = new S3WritingChartUploadStorage(s3, {
      environment: 'production',
      stagingBucket: OBJECT_STORE_BUCKETS.chartStaging,
      publicBucket: OBJECT_STORE_BUCKETS.chartPublic,
      publicBaseUrl: 'https://s3.wispace.app',
    });
    audioStorage = new S3SpeakingAudioAssetStorage(s3, {
      productionBucket: OBJECT_STORE_BUCKETS.audioProduction,
      sandboxBucket: OBJECT_STORE_BUCKETS.audioSandbox,
    });
    chartErasure = new EraseWritingChartUploads(
      new PostgresWritingChartUploadRepository(client),
      chartStorage,
      async () => NOW,
    );
    audioErasure = new EraseSpeakingAudio(
      audioRepository,
      audioStorage,
      async () => NOW,
    );
    await ensureBuckets(s3, Object.values(OBJECT_STORE_BUCKETS));
    for (const id of [ORG, OTHER_ORG]) {
      await pool.query(
        `INSERT INTO organizations (id, name, status) VALUES ($1, $1, 'active')
         ON CONFLICT DO NOTHING`,
        [id],
      );
    }
  });

  beforeEach(async () => {
    await pool.query(
      'DELETE FROM writing_chart_uploads WHERE organization_id = ANY($1)',
      [[ORG, OTHER_ORG]],
    );
    await pool.query(
      'DELETE FROM speaking_audio_assets WHERE organization_id = ANY($1)',
      [[ORG, OTHER_ORG]],
    );
    await pool.query(
      'DELETE FROM speaking_audio_upload_intents WHERE organization_id = ANY($1)',
      [[ORG, OTHER_ORG]],
    );
  });

  afterAll(async () => {
    await chartStorage.close();
    await audioStorage.close();
    await client.close();
    await pool.end();
  });

  /** A published chart row with its staging and public objects on the store. */
  async function chartUpload(
    organizationId = ORG,
    endUserId = USER,
  ): Promise<{ assetId: string; stagingKey: string; publishedKey: string }> {
    const upload = await storeChartUpload(
      pool,
      { organizationId, endUserId, status: 'published' },
      NOW,
    );
    await putObject(
      s3,
      OBJECT_STORE_BUCKETS.chartStaging,
      upload.stagingKey,
      'staging',
    );
    await putObject(
      s3,
      OBJECT_STORE_BUCKETS.chartPublic,
      upload.publishedKey,
      'published',
    );
    return upload;
  }

  async function chartObjects(upload: {
    stagingKey: string;
    publishedKey: string;
  }): Promise<boolean[]> {
    return [
      await objectExists(
        s3,
        OBJECT_STORE_BUCKETS.chartStaging,
        upload.stagingKey,
      ),
      await objectExists(
        s3,
        OBJECT_STORE_BUCKETS.chartPublic,
        upload.publishedKey,
      ),
    ];
  }

  /** An accepted audio asset row with its private object on the store. */
  async function audioAsset(
    organizationId = ORG,
    endUserId = USER,
  ): Promise<{ assetId: string; objectKey: string }> {
    const assetId = `aud_${ulid()}`;
    const objectKey = `orgs/${organizationId}/speaking/${assetId}/original`;
    await pool.query(
      `INSERT INTO speaking_audio_assets
         (id, organization_id, end_user_id, environment, object_key,
          content_type, byte_size, accepted_at, retention_expires_at)
       VALUES ($1, $2, $3, 'production', $4, 'audio/wav', 1024,
         now() - interval '1 hour', now() + interval '30 days')`,
      [assetId, organizationId, endUserId, objectKey],
    );
    await putObject(
      s3,
      OBJECT_STORE_BUCKETS.audioProduction,
      objectKey,
      'audio',
    );
    return { assetId, objectKey };
  }

  async function audioObjectExists(objectKey: string): Promise<boolean> {
    return objectExists(s3, OBJECT_STORE_BUCKETS.audioProduction, objectKey);
  }

  it('removes the subject chart objects and leaves another Organization and End-User with the same id', async () => {
    const subject = await chartUpload();
    const otherOrganization = await chartUpload(OTHER_ORG, USER);
    const otherUser = await chartUpload(ORG, OTHER_USER);

    await expect(
      executors()['writing_chart_uploads'](claim('writing_chart_uploads')),
    ).resolves.toMatchObject({
      kind: 'completed',
      evidence: { erased: 1, pending: 0 },
    });

    expect(await chartObjects(subject)).toEqual([false, false]);
    expect(await chartObjects(otherOrganization)).toEqual([true, true]);
    expect(await chartObjects(otherUser)).toEqual([true, true]);
    for (const upload of [otherOrganization, otherUser]) {
      await deleteObjectIfPresent(
        s3,
        OBJECT_STORE_BUCKETS.chartStaging,
        upload.stagingKey,
      );
      await deleteObjectIfPresent(
        s3,
        OBJECT_STORE_BUCKETS.chartPublic,
        upload.publishedKey,
      );
    }
  });

  it('continues a chart retry after part of the objects were deleted', async () => {
    const upload = await chartUpload();
    // A first pass that removed the staging object and then lost the store.
    await deleteObjectIfPresent(
      s3,
      OBJECT_STORE_BUCKETS.chartStaging,
      upload.stagingKey,
    );

    await expect(
      executors()['writing_chart_uploads'](claim('writing_chart_uploads')),
    ).resolves.toMatchObject({
      kind: 'completed',
      evidence: { erased: 1, pending: 0 },
    });
    expect(await chartObjects(upload)).toEqual([false, false]);
    const { rowCount } = await pool.query(
      'SELECT 1 FROM writing_chart_uploads WHERE id = $1',
      [upload.assetId],
    );
    expect(rowCount).toBe(0);
  });

  it('removes the subject audio objects and leaves another Organization and End-User with the same id', async () => {
    const subject = await audioAsset();
    const otherOrganization = await audioAsset(OTHER_ORG, USER);
    const otherUser = await audioAsset(ORG, OTHER_USER);

    await expect(
      executors()['speaking_audio'](claim('speaking_audio')),
    ).resolves.toMatchObject({
      kind: 'completed',
      evidence: { erased: 1, pending: 0 },
    });

    expect(await audioObjectExists(subject.objectKey)).toBe(false);
    expect(await audioObjectExists(otherOrganization.objectKey)).toBe(true);
    expect(await audioObjectExists(otherUser.objectKey)).toBe(true);
    for (const asset of [otherOrganization, otherUser]) {
      await deleteObjectIfPresent(
        s3,
        OBJECT_STORE_BUCKETS.audioProduction,
        asset.objectKey,
      );
    }
  });

  it('continues an audio retry after the object was already deleted', async () => {
    const asset = await audioAsset();
    await deleteObjectIfPresent(
      s3,
      OBJECT_STORE_BUCKETS.audioProduction,
      asset.objectKey,
    );

    await expect(
      executors()['speaking_audio'](claim('speaking_audio')),
    ).resolves.toMatchObject({
      kind: 'completed',
      evidence: { erased: 1, pending: 0 },
    });
    const { rowCount } = await pool.query(
      'SELECT 1 FROM speaking_audio_assets WHERE id = $1',
      [asset.assetId],
    );
    expect(rowCount).toBe(0);
  });

  it('keeps an unavailable store retryable instead of reporting the steps complete', async () => {
    const upload = await chartUpload();
    const asset = await audioAsset();
    const unreachable = objectStoreClientAt({
      host: new URL(OBJECT_STORE_ENDPOINT ?? '').hostname,
      port: 9,
    });
    try {
      const chart = new EraseWritingChartUploads(
        new PostgresWritingChartUploadRepository(client),
        new S3WritingChartUploadStorage(unreachable, {
          environment: 'production',
          stagingBucket: OBJECT_STORE_BUCKETS.chartStaging,
          publicBucket: OBJECT_STORE_BUCKETS.chartPublic,
          publicBaseUrl: 'https://s3.wispace.app',
        }),
        async () => NOW,
      );
      const audio = new EraseSpeakingAudio(
        audioRepository,
        new S3SpeakingAudioAssetStorage(unreachable, {
          productionBucket: OBJECT_STORE_BUCKETS.audioProduction,
          sandboxBucket: OBJECT_STORE_BUCKETS.audioSandbox,
        }),
        async () => NOW,
      );

      const unavailableExecutors = endUserErasureStepExecutors(
        erasureStepFixture({
          writingChartUploads: reportedErasureStep(
            async (subject, limit) => await chart.execute(subject, limit),
          ),
          speakingAudio: reportedErasureStep(
            async (subject, limit) => await audio.execute(subject, limit),
          ),
        }),
        { batchSize: 10 },
      );
      // Chart erasure reports the row pending, so its step stays in progress.
      await expect(
        unavailableExecutors['writing_chart_uploads'](
          claim('writing_chart_uploads'),
        ),
      ).resolves.toMatchObject({ kind: 'progress', evidence: { pending: 1 } });
      // Audio erasure surfaces the store outage; the sweep records it
      // unresolved and retries, rather than erasing the row.
      await expect(
        unavailableExecutors['speaking_audio'](claim('speaking_audio')),
      ).rejects.toMatchObject({
        code: 'SPEAKING_AUDIO_STORAGE_UNAVAILABLE',
      });
    } finally {
      unreachable.destroy();
    }

    const chartRow = await pool.query(
      'SELECT 1 FROM writing_chart_uploads WHERE id = $1',
      [upload.assetId],
    );
    expect(chartRow.rowCount).toBe(1);
    const audioRow = await pool.query(
      'SELECT 1 FROM speaking_audio_assets WHERE id = $1',
      [asset.assetId],
    );
    expect(audioRow.rowCount).toBe(1);
    expect(await chartObjects(upload)).toEqual([true, true]);
    expect(await audioObjectExists(asset.objectKey)).toBe(true);

    // The store returns: both steps finish on the next pass.
    await expect(
      executors()['writing_chart_uploads'](claim('writing_chart_uploads')),
    ).resolves.toMatchObject({
      kind: 'completed',
      evidence: { erased: 1, pending: 0 },
    });
    await expect(
      executors()['speaking_audio'](claim('speaking_audio')),
    ).resolves.toMatchObject({
      kind: 'completed',
      evidence: { erased: 1, pending: 0 },
    });
    expect(await chartObjects(upload)).toEqual([false, false]);
    expect(await audioObjectExists(asset.objectKey)).toBe(false);
  });
});
